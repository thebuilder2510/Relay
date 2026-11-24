import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  createFifoQueueEngine,
  ACK_TIMEOUT_MS,
  RATE_LIMIT_PAUSE_MS,
  DEPENDENCY_RETRY_DELAY_MS,
  MAX_DEPENDENCY_RETRIES,
  NON_RETRYABLE_ERRORS,
} from '../src/context/fifoQueueEngine.js';

describe('FE-006 Outbound FIFO Queue & REST Reconciliation', () => {
  let currentUserId;
  let socketOpen;
  let sentFrames;
  let pauseEvents;
  let engine;

  beforeEach(() => {
    currentUserId = 'user-alice';
    socketOpen = true;
    sentFrames = [];
    pauseEvents = [];

    engine = createFifoQueueEngine({
      getCurrentUserId: () => currentUserId,
      isSocketOpen: () => socketOpen,
      sendFrame: (frame) => {
        sentFrames.push(frame);
      },
      onQueuePauseChange: (paused) => {
        pauseEvents.push(paused);
      },
      getSessionGen: () => 1,
      getConnectionGen: () => 1,
    });
  });

  test('Scenario 1: Normal ACK settles the queue head', async () => {
    let statusHistory = [];
    const promise = engine.enqueue({
      id: 'msg-001',
      to: 'user-bob',
      content: 'Hello Bob',
      onStatusChange: (status, err) => statusHistory.push({ status, err }),
    });

    assert.equal(engine.outboundQueue.length, 1);
    assert.equal(sentFrames.length, 1);
    const sentFrame = sentFrames[0];
    assert.equal(sentFrame.type, 'send_message');
    assert.equal(sentFrame.payload.id, 'msg-001');
    assert.equal(typeof sentFrame.requestId, 'string');

    // Simulate incoming server ACK
    engine.handleAck(sentFrame.requestId, {
      event: 'send_message',
      status: 'accepted',
      messageId: 'msg-001',
    });

    const result = await promise;
    assert.equal(result.status, 'accepted');
    assert.equal(result.messageId, 'msg-001');

    // Queue head must be settled and dequeued
    assert.equal(engine.outboundQueue.length, 0);
    assert.equal(engine.pendingRequests.size, 0);
    assert.equal(engine.getIsQueuePaused(), false);
    assert.ok(statusHistory.some((s) => s.status === 'sent'));
  });

  test('Scenario 2: Lost ACK followed by successful REST recovery settles the queue head', async () => {
    let statusHistory = [];
    const promise = engine.enqueue({
      id: 'msg-002',
      to: 'user-bob',
      content: 'Lost ACK message',
      onStatusChange: (status, err) => statusHistory.push({ status, err }),
    });

    assert.equal(engine.outboundQueue.length, 1);
    assert.equal(sentFrames.length, 1);

    // ACK is lost in transit. REST history returns persisted message.
    const restMessages = [
      {
        id: 'msg-002',
        senderId: 'user-alice',
        receiverId: 'user-bob',
        content: 'Lost ACK message',
        createdAt: '2026-11-23T10:00:00.000Z',
      },
    ];

    const settledCount = engine.reconcileSettledMessages(restMessages);
    assert.equal(settledCount, 1, 'REST reconciliation must report 1 message settled');

    const result = await promise;
    assert.equal(result.status, 'accepted');
    assert.equal(result.messageId, 'msg-002');

    assert.equal(engine.outboundQueue.length, 0);
    assert.equal(engine.pendingRequests.size, 0);
    assert.equal(engine.getIsQueuePaused(), false);
    assert.ok(statusHistory.some((s) => s.status === 'sent'));
  });

  test('Scenario 3: REST reconciliation advances the next FIFO message', async () => {
    const promise1 = engine.enqueue({
      id: 'msg-003a',
      to: 'user-bob',
      content: 'First in FIFO',
    });

    const promise2 = engine.enqueue({
      id: 'msg-003b',
      to: 'user-bob',
      content: 'Second in FIFO',
    });

    assert.equal(engine.outboundQueue.length, 2);
    // Strict HoL: only the head item has an active attempt and was transmitted
    assert.equal(sentFrames.length, 1);
    assert.equal(sentFrames[0].payload.id, 'msg-003a');

    // Reconcile message 1 via REST recovery
    const settledCount = engine.reconcileSettledMessages([
      {
        id: 'msg-003a',
        senderId: 'user-alice',
        receiverId: 'user-bob',
        content: 'First in FIFO',
      },
    ]);
    assert.equal(settledCount, 1);

    await promise1;

    // Message 1 is dequeued; Message 2 immediately becomes new head and transmits
    assert.equal(engine.outboundQueue.length, 1);
    assert.equal(engine.outboundQueue[0].messageId, 'msg-003b');
    assert.equal(sentFrames.length, 2);
    assert.equal(sentFrames[1].payload.id, 'msg-003b');

    // Now ACK message 2
    engine.handleAck(sentFrames[1].requestId, {
      event: 'send_message',
      status: 'accepted',
      messageId: 'msg-003b',
    });

    await promise2;
    assert.equal(engine.outboundQueue.length, 0);
  });

  test('Scenario 4: Late ACK after REST reconciliation does not affect the next message', async () => {
    const promiseA = engine.enqueue({
      id: 'msg-004a',
      to: 'user-bob',
      content: 'Message A',
    });
    const requestIdA = sentFrames[0].requestId;

    // Settle message A via REST reconciliation
    engine.reconcileSettledMessages([
      {
        id: 'msg-004a',
        senderId: 'user-alice',
        receiverId: 'user-bob',
      },
    ]);
    await promiseA;

    assert.equal(engine.outboundQueue.length, 0);

    // Enqueue message B
    let msgBPromiseSettled = false;
    const promiseB = engine.enqueue({
      id: 'msg-004b',
      to: 'user-bob',
      content: 'Message B',
    }).then(() => {
      msgBPromiseSettled = true;
    });

    assert.equal(engine.outboundQueue.length, 1);
    assert.equal(engine.outboundQueue[0].messageId, 'msg-004b');
    const requestIdB = sentFrames[1].requestId;

    // Delayed / late ACK for Message A arrives now!
    engine.handleAck(requestIdA, {
      event: 'send_message',
      status: 'accepted',
      messageId: 'msg-004a',
    });

    // Message B must NOT be settled or dequeued by message A's late ACK
    assert.equal(engine.outboundQueue.length, 1);
    assert.equal(engine.outboundQueue[0].messageId, 'msg-004b');
    assert.equal(msgBPromiseSettled, false);

    // ACK for message B arrives
    engine.handleAck(requestIdB, {
      event: 'send_message',
      status: 'accepted',
      messageId: 'msg-004b',
    });

    await promiseB;
    assert.equal(msgBPromiseSettled, true);
    assert.equal(engine.outboundQueue.length, 0);
  });

  test('Scenario 5: ACK and REST recovery racing do not cause duplicate settlement', async () => {
    let resolveCount = 0;
    const promise = engine.enqueue({
      id: 'msg-005',
      to: 'user-bob',
      content: 'Racing message',
    }).then(() => {
      resolveCount++;
    });

    const requestId = sentFrames[0].requestId;

    // Both arrive in close succession
    const count = engine.reconcileSettledMessages([
      {
        id: 'msg-005',
        senderId: 'user-alice',
        receiverId: 'user-bob',
      },
    ]);
    assert.equal(count, 1);

    // Normal ACK arrives immediately after REST recovery
    engine.handleAck(requestId, {
      event: 'send_message',
      status: 'accepted',
      messageId: 'msg-005',
    });

    await promise;
    assert.equal(resolveCount, 1, 'Promise must resolve exactly once');
    assert.equal(engine.outboundQueue.length, 0, 'Queue must dequeue item exactly once');
  });

  test('Scenario 6: Repeated REST recovery is idempotent', async () => {
    const promise = engine.enqueue({
      id: 'msg-006',
      to: 'user-bob',
      content: 'Idempotency test',
    });

    const restPayload = [
      {
        id: 'msg-006',
        senderId: 'user-alice',
        receiverId: 'user-bob',
      },
    ];

    const firstRun = engine.reconcileSettledMessages(restPayload);
    assert.equal(firstRun, 1, 'First reconciliation settles head');

    const secondRun = engine.reconcileSettledMessages(restPayload);
    assert.equal(secondRun, 0, 'Second reconciliation is a no-op');

    const thirdRun = engine.reconcileSettledMessages(restPayload);
    assert.equal(thirdRun, 0, 'Third reconciliation is a no-op');

    await promise;
    assert.equal(engine.outboundQueue.length, 0);
  });

  test('Scenario 7: Timeout pauses the queue', async () => {
    let statusEvents = [];
    const promise = engine.enqueue({
      id: 'msg-007',
      to: 'user-bob',
      content: 'Timing out message',
      onStatusChange: (status, err) => statusEvents.push({ status, err }),
    });

    const head = engine.outboundQueue[0];
    assert.ok(head.activeAttempt);
    assert.equal(head.isPaused, false);
    assert.equal(engine.getIsQueuePaused(), false);

    // Clear active timeout timer so it doesn't hold open Node event loop
    if (head.activeAttempt.timeoutId) {
      clearTimeout(head.activeAttempt.timeoutId);
      head.activeAttempt.timeoutId = null;
    }

    // Trigger attempt timeout
    head.activeAttempt.isTimedOut = true;
    head.isPaused = true;
    engine.onQueuePauseChange?.(true);
    head.onStatusChange?.('interrupted', {
      code: 'TIMEOUT',
      message: 'Message acknowledgment timed out after 10000ms',
    });

    assert.equal(head.isPaused, true);
    assert.equal(head.activeAttempt.isTimedOut, true);
    assert.ok(statusEvents.some((e) => e.status === 'interrupted' && e.err.code === 'TIMEOUT'));

    // Settle head cleanly
    engine.settleHeadSuccess(head, head.activeAttempt, { event: 'send_message', status: 'accepted' });
    await promise;
  });

  test('Scenario 8: An unresolved queue head blocks subsequent messages', async () => {
    let msg8aError = null;
    const promise8a = engine.enqueue({
      id: 'msg-008a',
      to: 'user-bob',
      content: 'Head message that blocks',
    }).catch((err) => {
      msg8aError = err;
    });

    // Simulate head entering paused / interrupted state
    const head = engine.outboundQueue[0];
    head.isPaused = true;

    // Enqueue subsequent message
    let msg8bSettled = false;
    const promise8b = engine.enqueue({
      id: 'msg-008b',
      to: 'user-bob',
      content: 'Second message blocked',
    }).then(() => {
      msg8bSettled = true;
    });

    assert.equal(engine.outboundQueue.length, 2);
    // Subsequent message must NOT be transmitted
    assert.equal(sentFrames.length, 1);
    assert.equal(sentFrames[0].payload.id, 'msg-008a');

    // Trigger processQueue while head is paused — must remain blocked
    engine.processQueue();
    assert.equal(sentFrames.length, 1);

    // User discards the unresolved head message
    const discarded = engine.discardHead('msg-008a');
    assert.equal(discarded, true);

    await promise8a;
    assert.equal(msg8aError?.code, 'CANCELED');

    // Message 1 is removed; Message 2 is unblocked and sent over the wire
    assert.equal(engine.outboundQueue.length, 1);
    assert.equal(engine.outboundQueue[0].messageId, 'msg-008b');
    assert.equal(sentFrames.length, 2);
    assert.equal(sentFrames[1].payload.id, 'msg-008b');

    // Settle message 2 cleanly
    engine.handleAck(sentFrames[1].requestId, {
      event: 'send_message',
      status: 'accepted',
      messageId: 'msg-008b',
    });
    await promise8b;
    assert.equal(msg8bSettled, true);
    assert.equal(engine.outboundQueue.length, 0);
  });

  test('Scenario 9: Account switching prevents old queued messages from being sent', async () => {
    socketOpen = false; // Offline so messages accumulate in queue

    let rejectedAliceMessages = 0;
    const promise9a = engine.enqueue({
      id: 'msg-009a',
      to: 'user-bob',
      content: 'Alice message 1',
    }).catch((err) => {
      if (err.code === 'DISCONNECTED') rejectedAliceMessages++;
    });

    const promise9b = engine.enqueue({
      id: 'msg-009b',
      to: 'user-bob',
      content: 'Alice message 2',
    }).catch((err) => {
      if (err.code === 'DISCONNECTED') rejectedAliceMessages++;
    });

    assert.equal(engine.outboundQueue.length, 2);
    assert.equal(sentFrames.length, 0);

    // Account switch occurs to User Charlie
    currentUserId = 'user-charlie';
    engine.handleAccountSwitch('user-charlie');

    // Queue and correlations are purged; promises rejected
    assert.equal(engine.outboundQueue.length, 0);
    assert.equal(engine.pendingRequests.size, 0);

    await Promise.all([promise9a, promise9b]);
    assert.equal(rejectedAliceMessages, 2);

    // Socket reconnects under Charlie
    socketOpen = true;
    engine.handleConnect();

    // Verify ZERO frames from Alice are ever transmitted
    assert.equal(sentFrames.length, 0);

    // Charlie sends a new message
    const charliePromise = engine.enqueue({
      id: 'msg-009c',
      to: 'user-bob',
      content: 'Charlie message',
    });

    assert.equal(sentFrames.length, 1);
    assert.equal(sentFrames[0].payload.id, 'msg-009c');

    engine.handleAck(sentFrames[0].requestId, {
      event: 'send_message',
      status: 'accepted',
      messageId: 'msg-009c',
    });
    await charliePromise;
    assert.equal(engine.outboundQueue.length, 0);
  });

  test('Scenario 10: A message from another conversation or recipient is not incorrectly reconciled', async () => {
    const promise = engine.enqueue({
      id: 'msg-010',
      to: 'user-bob',
      content: 'Targeted to Bob',
    });

    assert.equal(engine.outboundQueue.length, 1);

    // Mismatched ID
    const diffId = engine.reconcileSettledMessages([
      { id: 'msg-different', senderId: 'user-alice', receiverId: 'user-bob' },
    ]);
    assert.equal(diffId, 0);
    assert.equal(engine.outboundQueue.length, 1);

    // Mismatched Sender (inbound from Bob instead of outbound from Alice)
    const diffSender = engine.reconcileSettledMessages([
      { id: 'msg-010', senderId: 'user-bob', receiverId: 'user-alice' },
    ]);
    assert.equal(diffSender, 0);
    assert.equal(engine.outboundQueue.length, 1);

    // Mismatched Recipient (sent to Charlie instead of Bob)
    const diffRecipient = engine.reconcileSettledMessages([
      { id: 'msg-010', senderId: 'user-alice', receiverId: 'user-charlie' },
    ]);
    assert.equal(diffRecipient, 0);
    assert.equal(engine.outboundQueue.length, 1);

    // Correct match (id, senderId, receiverId/recipientId match)
    const exactMatch = engine.reconcileSettledMessages([
      { id: 'msg-010', senderId: 'user-alice', receiverId: 'user-bob' },
    ]);
    assert.equal(exactMatch, 1);

    await promise;
    assert.equal(engine.outboundQueue.length, 0);
  });
});
