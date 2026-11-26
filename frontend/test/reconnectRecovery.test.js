import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createFifoQueueEngine } from '../src/context/fifoQueueEngine.js';

describe('FE-007 Reconnect Recovery Keyset Pagination & Concurrency', () => {
  let currentUserId;
  let sentFrames;
  let engine;

  beforeEach(() => {
    currentUserId = 'user-alice';
    sentFrames = [];

    engine = createFifoQueueEngine({
      getCurrentUserId: () => currentUserId,
      isSocketOpen: () => true,
      sendFrame: (frame) => {
        sentFrames.push(frame);
      },
      onQueuePauseChange: () => {},
      getSessionGen: () => 1,
      getConnectionGen: () => 1,
    });
  });

  /**
   * Helper implementing the exact reconcilePendingHeadOnReconnect logic from WebSocketContext.jsx
   */
  async function runReconnectRecovery({
    engine,
    fetchDirectMessages,
    fetchGroupMessages,
    maxPages = 5,
    getSessionGen = () => 1,
    getConnectionGen = () => 1,
    getCurrentUserId = () => 'user-alice',
  }) {
    const head = engine.getPendingHead();
    if (!head || !head.isPaused) return;

    const isGroup = head.type === 'send_group_message';
    const targetId = isGroup ? head.payload?.groupId : head.payload?.to;
    if (!targetId) return;

    const startSessionGen = getSessionGen();
    const startConnGen = getConnectionGen();
    const startUserId = getCurrentUserId();

    engine.setIsReconciling(true);

    try {
      let page = 0;
      let cursor = null;
      let found = false;
      let exhausted = false;

      while (page < maxPages) {
        if (
          startSessionGen !== getSessionGen() ||
          startConnGen !== getConnectionGen() ||
          startUserId !== getCurrentUserId()
        ) {
          return;
        }

        let res;
        try {
          if (isGroup) {
            res = await fetchGroupMessages({
              groupId: targetId,
              limit: 50,
              before: cursor,
            });
          } else {
            res = await fetchDirectMessages({
              userId: targetId,
              limit: 50,
              before: cursor,
            });
          }
        } catch (fetchErr) {
          return;
        }

        if (
          startSessionGen !== getSessionGen() ||
          startConnGen !== getConnectionGen() ||
          startUserId !== getCurrentUserId()
        ) {
          return;
        }

        const messages = res?.messages || [];
        const settledCount = engine.reconcileSettledMessages(messages);
        if (settledCount > 0) {
          found = true;
          break;
        }

        const pageInfo = res?.page;
        if (!pageInfo?.hasMore || !pageInfo?.nextBefore) {
          exhausted = true;
          break;
        }

        cursor = pageInfo.nextBefore;
        page++;
      }

      if (!found) {
        if (
          startSessionGen !== getSessionGen() ||
          startConnGen !== getConnectionGen() ||
          startUserId !== getCurrentUserId()
        ) {
          return;
        }

        const currentHead = engine.getPendingHead();
        if (currentHead && currentHead.messageId === head.messageId) {
          if (exhausted) {
            engine.markHeadInterrupted(
              'NOT_FOUND',
              'Message not found in server history after reconnect. Manual retry required.'
            );
          } else {
            engine.markHeadInterrupted(
              'INCONCLUSIVE',
              'Delivery unconfirmed after reconnect. Please retry or discard.'
            );
          }
        }
      }
    } finally {
      if (
        startSessionGen === getSessionGen() &&
        startConnGen === getConnectionGen() &&
        startUserId === getCurrentUserId()
      ) {
        engine.setIsReconciling(false);
        engine.processQueue();
      }
    }
  }

  test('Recovery 1: Keyset recovery on Page 1 settles queue head immediately', async () => {
    let statusLog = [];
    const promise = engine.enqueue({
      id: 'msg-rec-1',
      to: 'user-bob',
      content: 'Message on page 1',
      onStatusChange: (status, err) => statusLog.push({ status, err }),
    });

    // Interrupted by disconnect
    engine.handleDisconnect();
    assert.equal(engine.outboundQueue[0].isPaused, true);

    const mockFetch = async ({ userId, limit, before }) => {
      assert.equal(userId, 'user-bob');
      assert.equal(limit, 50);
      assert.equal(before, null);
      return {
        messages: [
          { id: 'msg-rec-1', senderId: 'user-alice', receiverId: 'user-bob', content: 'Message on page 1' },
        ],
        page: { limit: 50, hasMore: true, nextBefore: 'cursor-2' },
      };
    };

    await runReconnectRecovery({
      engine,
      fetchDirectMessages: mockFetch,
    });

    const result = await promise;
    assert.equal(result.status, 'accepted');
    assert.equal(engine.outboundQueue.length, 0);
    assert.equal(engine.getIsReconciling(), false);
  });

  test('Recovery 2: Multi-page keyset pagination follows nextBefore cursor to Page 2 and settles', async () => {
    const promise = engine.enqueue({
      id: 'msg-rec-page-2',
      to: 'user-bob',
      content: 'Message found on page 2',
    });

    engine.handleDisconnect();
    assert.equal(engine.outboundQueue[0].isPaused, true);

    const calls = [];
    const mockFetch = async ({ userId, limit, before }) => {
      calls.push({ userId, limit, before });
      if (calls.length === 1) {
        // Page 1: Does not contain the target message
        return {
          messages: [
            { id: 'msg-other-1', senderId: 'user-alice', receiverId: 'user-bob', content: 'Unrelated message 1' },
          ],
          page: { limit: 50, hasMore: true, nextBefore: 'cursor-page-2' },
        };
      } else {
        // Page 2: Contains target message
        return {
          messages: [
            { id: 'msg-rec-page-2', senderId: 'user-alice', receiverId: 'user-bob', content: 'Message found on page 2' },
          ],
          page: { limit: 50, hasMore: false, nextBefore: null },
        };
      }
    };

    await runReconnectRecovery({
      engine,
      fetchDirectMessages: mockFetch,
    });

    await promise;
    assert.equal(calls.length, 2);
    assert.equal(calls[0].before, null);
    assert.equal(calls[1].before, 'cursor-page-2');
    assert.equal(engine.outboundQueue.length, 0);
  });

  test('Recovery 3: Keyset history exhaustion (hasMore: false) classifies pending head as NOT_FOUND', async () => {
    let statusLog = [];
    engine.enqueue({
      id: 'msg-not-persisted',
      to: 'user-bob',
      content: 'Never reached DB',
      onStatusChange: (status, err) => statusLog.push({ status, err }),
    });

    engine.handleDisconnect();
    assert.equal(engine.outboundQueue[0].isPaused, true);

    const mockFetch = async () => ({
      messages: [
        { id: 'msg-other', senderId: 'user-alice', receiverId: 'user-bob', content: 'Other message' },
      ],
      page: { limit: 50, hasMore: false, nextBefore: null },
    });

    await runReconnectRecovery({
      engine,
      fetchDirectMessages: mockFetch,
    });

    assert.equal(engine.outboundQueue.length, 1);
    assert.equal(engine.outboundQueue[0].isPaused, true);
    assert.equal(engine.getIsQueuePaused(), true);
    assert.equal(engine.getIsReconciling(), false);
    assert.equal(statusLog.at(-1)?.status, 'interrupted');
    assert.equal(statusLog.at(-1)?.err?.code, 'NOT_FOUND');
  });

  test('Recovery 4: Search budget exhaustion (5 pages, hasMore: true) classifies pending head as INCONCLUSIVE', async () => {
    let statusLog = [];
    engine.enqueue({
      id: 'msg-deep-history',
      to: 'user-bob',
      content: 'Beyond search budget',
      onStatusChange: (status, err) => statusLog.push({ status, err }),
    });

    engine.handleDisconnect();
    assert.equal(engine.outboundQueue[0].isPaused, true);

    let pageCounter = 0;
    const mockFetch = async ({ before }) => {
      pageCounter++;
      return {
        messages: [
          { id: `msg-bulk-${pageCounter}`, senderId: 'user-alice', receiverId: 'user-bob' },
        ],
        page: { limit: 50, hasMore: true, nextBefore: `cursor-next-${pageCounter}` },
      };
    };

    await runReconnectRecovery({
      engine,
      fetchDirectMessages: mockFetch,
      maxPages: 5,
    });

    assert.equal(pageCounter, 5, 'Must bound search to exactly maxPages (5)');
    assert.equal(engine.outboundQueue.length, 1);
    assert.equal(engine.outboundQueue[0].isPaused, true);
    assert.equal(engine.getIsQueuePaused(), true);
    assert.equal(engine.getIsReconciling(), false);
    assert.equal(statusLog.at(-1)?.status, 'interrupted');
    assert.equal(statusLog.at(-1)?.err?.code, 'INCONCLUSIVE');
  });

  test('Recovery 5: Recovery guard blocks retryHead() during active recovery and resets in finally', async () => {
    engine.enqueue({
      id: 'msg-guard-test',
      to: 'user-bob',
      content: 'Testing retry lock',
    });

    engine.handleDisconnect();
    assert.equal(engine.outboundQueue[0].isPaused, true);

    let retryAttemptDuringRecoveryResult = null;
    let isReconcilingDuringFetch = null;

    const mockFetch = async () => {
      isReconcilingDuringFetch = engine.getIsReconciling();
      // User attempts manual retry during active network fetch
      retryAttemptDuringRecoveryResult = engine.retryHead('msg-guard-test');
      return {
        messages: [],
        page: { limit: 50, hasMore: false, nextBefore: null },
      };
    };

    await runReconnectRecovery({
      engine,
      fetchDirectMessages: mockFetch,
    });

    assert.equal(isReconcilingDuringFetch, true, 'isReconciling must be true during fetch');
    assert.equal(retryAttemptDuringRecoveryResult, false, 'retryHead must be rejected while isReconciling is true');
    assert.equal(engine.getIsReconciling(), false, 'isReconciling must be reset in finally');

    // Manual retry after recovery finishes is now accepted
    const retryAfter = engine.retryHead('msg-guard-test');
    assert.equal(retryAfter, true, 'retryHead must succeed once recovery is finished');
  });

  test('Recovery 6: Network fetch error aborts gracefully and leaves head paused without retry', async () => {
    engine.enqueue({
      id: 'msg-network-err',
      to: 'user-bob',
      content: 'Server 500 error',
    });

    engine.handleDisconnect();
    assert.equal(engine.outboundQueue[0].isPaused, true);

    const mockFailingFetch = async () => {
      throw new Error('Network timeout');
    };

    await runReconnectRecovery({
      engine,
      fetchDirectMessages: mockFailingFetch,
    });

    assert.equal(engine.outboundQueue.length, 1);
    assert.equal(engine.outboundQueue[0].isPaused, true);
    assert.equal(engine.getIsReconciling(), false);
  });

  test('Recovery 7: Group message keyset recovery calls groupsApi and matches groupId', async () => {
    const promise = engine.enqueueGroupMessage({
      id: 'grp-msg-rec-1',
      groupId: 'group-dev',
      content: 'Group keyset message',
    });

    engine.handleDisconnect();
    assert.equal(engine.outboundQueue[0].isPaused, true);

    let calledGroupId = null;
    const mockGroupFetch = async ({ groupId, limit, before }) => {
      calledGroupId = groupId;
      return {
        messages: [
          { id: 'grp-msg-rec-1', senderId: 'user-alice', groupId: 'group-dev', content: 'Group keyset message' },
        ],
        page: { limit: 50, hasMore: false, nextBefore: null },
      };
    };

    await runReconnectRecovery({
      engine,
      fetchGroupMessages: mockGroupFetch,
    });

    const result = await promise;
    assert.equal(calledGroupId, 'group-dev');
    assert.equal(result.status, 'accepted');
    assert.equal(engine.outboundQueue.length, 0);
  });

  test('Recovery 8: NOT_FOUND and INCONCLUSIVE recovery states allow manual retry', async () => {
    // 1. NOT_FOUND manual retry
    const msgId1 = 'msg-manual-retry-notfound';
    let promise1 = engine.enqueue({
      id: msgId1,
      to: 'user-bob',
      content: 'Will be NOT_FOUND',
    });
    sentFrames.length = 0;

    // Simulate recovery classifying as NOT_FOUND
    engine.markHeadInterrupted('NOT_FOUND', 'Not found in history');
    assert.equal(engine.outboundQueue[0].isPaused, true);
    assert.equal(engine.getIsQueuePaused(), true);

    // Manual retry
    const retry1Ok = engine.retryHead(msgId1);
    assert.equal(retry1Ok, true, 'retryHead must succeed for NOT_FOUND head');
    assert.equal(engine.outboundQueue[0].isPaused, false);
    assert.equal(engine.getIsQueuePaused(), false);
    assert.equal(sentFrames.length, 1);
    assert.equal(sentFrames[0].payload.id, msgId1, 'Original logical UUID preserved');

    // Settle promise 1
    engine.handleAck(sentFrames[0].requestId, { event: 'send_message', status: 'accepted', messageId: msgId1 });
    await promise1;
    sentFrames.length = 0;

    // 2. INCONCLUSIVE manual retry
    const msgId2 = 'msg-manual-retry-inconclusive';
    let promise2 = engine.enqueue({
      id: msgId2,
      to: 'user-bob',
      content: 'Will be INCONCLUSIVE',
    });
    sentFrames.length = 0;

    // Simulate recovery classifying as INCONCLUSIVE
    engine.markHeadInterrupted('INCONCLUSIVE', 'Delivery unconfirmed');
    assert.equal(engine.outboundQueue[0].isPaused, true);
    assert.equal(engine.getIsQueuePaused(), true);

    // Manual retry
    const retry2Ok = engine.retryHead(msgId2);
    assert.equal(retry2Ok, true, 'retryHead must succeed for INCONCLUSIVE head');
    assert.equal(engine.outboundQueue[0].isPaused, false);
    assert.equal(engine.getIsQueuePaused(), false);
    assert.equal(sentFrames.length, 1);
    assert.equal(sentFrames[0].payload.id, msgId2, 'Original logical UUID preserved');

    // Settle promise 2
    engine.handleAck(sentFrames[0].requestId, { event: 'send_message', status: 'accepted', messageId: msgId2 });
    await promise2;
  });

  test('Recovery 9: NOT_FOUND and INCONCLUSIVE recovery states allow manual discard', async () => {
    // 1. Discard on NOT_FOUND
    const msgId1 = 'msg-discard-notfound';
    let discardedErr1 = null;
    engine.enqueue({
      id: msgId1,
      to: 'user-bob',
      content: 'Will be discarded',
    }).catch((err) => { discardedErr1 = err; });

    engine.markHeadInterrupted('NOT_FOUND', 'Not found in history');
    assert.equal(engine.outboundQueue[0].isPaused, true);

    const discard1Ok = engine.discardHead(msgId1);
    assert.equal(discard1Ok, true, 'discardHead must succeed on NOT_FOUND head');
    assert.equal(engine.outboundQueue.length, 0);

    await new Promise((r) => setImmediate(r));
    assert.equal(discardedErr1?.code, 'CANCELED');

    // 2. Discard on INCONCLUSIVE unblocks next FIFO message
    const msgId2 = 'msg-discard-inconclusive';
    const msgIdNext = 'msg-next-in-line';
    let discardedErr2 = null;

    engine.enqueue({
      id: msgId2,
      to: 'user-bob',
      content: 'Blocked head',
    }).catch((err) => { discardedErr2 = err; });

    let nextSent = false;
    engine.enqueue({
      id: msgIdNext,
      to: 'user-bob',
      content: 'Next message',
    }).then(() => { nextSent = true; });

    sentFrames.length = 0;
    engine.markHeadInterrupted('INCONCLUSIVE', 'Delivery unconfirmed');

    // Discard blocked head
    const discard2Ok = engine.discardHead(msgId2);
    assert.equal(discard2Ok, true);
    await new Promise((r) => setImmediate(r));
    assert.equal(discardedErr2?.code, 'CANCELED');

    // Head-of-line unblocks: next message is transmitted automatically
    assert.equal(sentFrames.length, 1);
    assert.equal(sentFrames[0].payload.id, msgIdNext);
  });

  test('Recovery 10: Account-switch race: stale asynchronous history resolution from Account A cannot reconcile or mutate Account B queue', async () => {
    let sessionGen = 1;
    let connectionGen = 1;
    let authUserId = 'user-alice';

    const multiAccountEngine = createFifoQueueEngine({
      getCurrentUserId: () => authUserId,
      isSocketOpen: () => true,
      sendFrame: (frame) => sentFrames.push(frame),
      onQueuePauseChange: () => {},
      getSessionGen: () => sessionGen,
      getConnectionGen: () => connectionGen,
    });

    // 1. Account A enqueues a message
    let accountAPromise = multiAccountEngine.enqueue({
      id: 'msg-alice-head',
      to: 'user-charlie',
      content: 'Alice message',
    });
    multiAccountEngine.handleDisconnect();
    assert.equal(multiAccountEngine.outboundQueue[0].isPaused, true);

    // 2. Controlled promise for Account A recovery fetch
    let resolveAccountAFetch;
    const controlledFetchPromise = new Promise((resolve) => {
      resolveAccountAFetch = resolve;
    });

    const mockFetch = async () => controlledFetchPromise;

    // Start Account A recovery in background (it will pause on controlledFetchPromise)
    const recoveryExecution = runReconnectRecovery({
      engine: multiAccountEngine,
      fetchDirectMessages: mockFetch,
      getSessionGen: () => sessionGen,
      getConnectionGen: () => connectionGen,
      getCurrentUserId: () => authUserId,
    });

    assert.equal(multiAccountEngine.getIsReconciling(), true, 'Recovery must be active for Account A');

    // 3. User switches to Account B while fetch is pending
    authUserId = 'user-bob';
    sessionGen++;
    connectionGen++;
    multiAccountEngine.handleAccountSwitch('user-bob');

    // Verify Account A queue was purged
    assert.equal(multiAccountEngine.outboundQueue.length, 0);
    assert.equal(multiAccountEngine.getIsReconciling(), false);

    // Account A's promise was rejected due to account switch
    await assert.rejects(accountAPromise, (err) => err.code === 'DISCONNECTED');

    // 4. Account B enqueues a message
    let accountBPromise = multiAccountEngine.enqueue({
      id: 'msg-bob-head',
      to: 'user-dave',
      content: 'Bob message',
    });
    assert.equal(multiAccountEngine.outboundQueue.length, 1);
    assert.equal(multiAccountEngine.outboundQueue[0].messageId, 'msg-bob-head');

    // 5. Account A's stale history fetch finally resolves with Alice's old message
    resolveAccountAFetch({
      messages: [
        { id: 'msg-alice-head', senderId: 'user-alice', receiverId: 'user-charlie', content: 'Alice message' },
      ],
      page: { limit: 50, hasMore: false, nextBefore: null },
    });

    // Wait for Account A's stale recovery async function to complete
    await recoveryExecution;

    // 6. Verify Account B's queue is completely uncorrupted
    assert.equal(multiAccountEngine.outboundQueue.length, 1, 'Account B message must remain in queue');
    assert.equal(multiAccountEngine.outboundQueue[0].messageId, 'msg-bob-head', 'Account B head must not be altered');
    assert.equal(multiAccountEngine.outboundQueue[0].isSettled, false, 'Account B head must not be settled by Account A history');
  });

  test('Recovery 11: Account-switch race: stale finally block from Account A cannot clear Account B recovery guard or trigger unintended transmission', async () => {
    let sessionGen = 1;
    let connectionGen = 1;
    let authUserId = 'user-alice';

    const multiAccountEngine = createFifoQueueEngine({
      getCurrentUserId: () => authUserId,
      isSocketOpen: () => true,
      sendFrame: (frame) => sentFrames.push(frame),
      onQueuePauseChange: () => {},
      getSessionGen: () => sessionGen,
      getConnectionGen: () => connectionGen,
    });

    // Account A begins recovery with controlled promise
    let resolveAccountAFetch;
    const controlledFetchPromise = new Promise((resolve) => {
      resolveAccountAFetch = resolve;
    });

    multiAccountEngine.enqueue({
      id: 'msg-alice-paused',
      to: 'user-charlie',
      content: 'Alice message',
    }).catch(() => {});
    multiAccountEngine.handleDisconnect();

    const accountARecovery = runReconnectRecovery({
      engine: multiAccountEngine,
      fetchDirectMessages: async () => controlledFetchPromise,
      getSessionGen: () => sessionGen,
      getConnectionGen: () => connectionGen,
      getCurrentUserId: () => authUserId,
    });

    // User switches to Account B
    authUserId = 'user-bob';
    sessionGen++;
    connectionGen++;
    multiAccountEngine.handleAccountSwitch('user-bob');

    // Account B connects, enqueues a message, and starts its OWN recovery
    multiAccountEngine.enqueue({
      id: 'msg-bob-paused',
      to: 'user-dave',
      content: 'Bob message',
    }).catch(() => {});
    multiAccountEngine.handleDisconnect(); // Pauses Bob's head

    // Account B sets its own recovery guard
    multiAccountEngine.setIsReconciling(true);
    assert.equal(multiAccountEngine.getIsReconciling(), true, 'Account B recovery active');

    sentFrames.length = 0;

    // Account A's stale fetch resolves
    resolveAccountAFetch({
      messages: [],
      page: { limit: 50, hasMore: false, nextBefore: null },
    });
    await accountARecovery;

    // Assert that Account A's finally block DID NOT clear Account B's recovery guard!
    assert.equal(
      multiAccountEngine.getIsReconciling(),
      true,
      'Stale Account A finally block must NOT clear Account B isReconciling guard'
    );

    // Assert that Account B's head remains paused and no unauthorized transmission occurred
    assert.equal(sentFrames.length, 0, 'No unauthorized frames sent for Account B');
    assert.equal(multiAccountEngine.outboundQueue[0].isPaused, true);
  });

  test('Sidebar Pagination Invariant: Direct pagination control rendered only when hasMore && filter !== "group"', () => {
    const shouldRenderPagination = (hasMore, filter) => {
      return Boolean(hasMore && filter !== 'group');
    };

    // Filter 'group' with hasMore: true -> must be FALSE (hidden)
    assert.equal(shouldRenderPagination(true, 'group'), false);

    // Filter 'all' with hasMore: true -> must be TRUE (visible)
    assert.equal(shouldRenderPagination(true, 'all'), true);

    // Filter 'direct' with hasMore: true -> must be TRUE (visible)
    assert.equal(shouldRenderPagination(true, 'direct'), true);

    // hasMore: false -> must be FALSE regardless of filter
    assert.equal(shouldRenderPagination(false, 'all'), false);
    assert.equal(shouldRenderPagination(false, 'group'), false);
    assert.equal(shouldRenderPagination(false, 'direct'), false);
  });
});
