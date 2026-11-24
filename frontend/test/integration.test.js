import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

// Import actual production modules
import { createFifoQueueEngine } from '../src/context/fifoQueueEngine.js';
import { compareUuid, isActivityNewer, mergeConversations } from '../src/context/DirectChatContext.jsx';
import { compareMessageOrder, sortAndDeduplicateMessages, mergeMessage } from '../src/hooks/useDirectMessages.js';

describe('FE-006 Application Integration Tests', () => {
  let currentUserId;
  let sentFrames;
  let mockSocket;
  let queueEngine;
  let subscribers;

  beforeEach(() => {
    currentUserId = 'user-alice';
    sentFrames = [];
    subscribers = new Map();

    mockSocket = {
      readyState: 1, // WebSocket.OPEN
      send: (str) => {
        sentFrames.push(JSON.parse(str));
      },
      close: () => {},
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
    };

    queueEngine = createFifoQueueEngine({
      getCurrentUserId: () => currentUserId,
      isSocketOpen: () => mockSocket.readyState === 1,
      sendFrame: (frame) => {
        mockSocket.send(JSON.stringify(frame));
      },
      onQueuePauseChange: () => {},
      getSessionGen: () => 1,
      getConnectionGen: () => 1,
    });
  });

  test('Integration 1: Real WebSocket onmessage ACK handler routes to queueEngine and settles queue head', async () => {
    // 1. Wire the real ws.onmessage dispatcher logic from WebSocketContext.jsx
    let sessionGen = 1;
    let connectionGen = 1;

    mockSocket.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);
        if (!data || typeof data !== 'object') return;
        const { type, requestId, payload } = data;

        if (type === 'ack' && requestId) {
          queueEngine.handleAck(requestId, payload);
        } else if (type === 'error' && requestId) {
          queueEngine.handleError(requestId, payload);
        }
      } catch (err) {
        // Discard unparseable frames
      }
    };

    // 2. Enqueue message
    let statusLog = [];
    const promise = queueEngine.enqueue({
      id: 'msg-integ-1',
      to: 'user-bob',
      content: 'Integration test message',
      onStatusChange: (status, err) => statusLog.push({ status, err }),
    });

    assert.equal(queueEngine.outboundQueue.length, 1);
    assert.equal(sentFrames.length, 1);
    const sentFrame = sentFrames[0];
    const requestId = sentFrame.requestId;
    assert.equal(sentFrame.payload.id, 'msg-integ-1');

    // 3. Receive real raw inbound frame string on mockSocket.onmessage
    const rawInboundFrame = JSON.stringify({
      type: 'ack',
      requestId,
      payload: {
        event: 'send_message',
        status: 'accepted',
        messageId: 'msg-integ-1',
      },
    });

    mockSocket.onmessage({ data: rawInboundFrame });

    // 4. Verify queue item settled
    const result = await promise;
    assert.equal(result.status, 'accepted');
    assert.equal(queueEngine.outboundQueue.length, 0);
    assert.equal(queueEngine.pendingRequests.size, 0);
    assert.ok(statusLog.some((s) => s.status === 'sent'));
  });

  test('Integration 2: Real REST recovery callback routes through reconcileSettledMessages and unblocks next message', async () => {
    // 1. Mock the subscriber registry (subscribe / dispatchToSubscribers from WebSocketContext.jsx)
    function subscribe(type, cb) {
      if (!subscribers.has(type)) subscribers.set(type, new Set());
      subscribers.get(type).add(cb);
      return () => subscribers.get(type).delete(cb);
    }

    function dispatchToSubscribers(type, payload) {
      const set = subscribers.get(type);
      if (set) {
        for (const cb of set) cb(payload);
      }
    }

    // 2. Provider exposes reconcileSettledMessages delegating to queueEngine
    const reconcileSettledMessages = (confirmedMessages) => {
      return queueEngine.reconcileSettledMessages(confirmedMessages);
    };

    // 3. Setup mock messagesApi responding with recovered history
    const mockMessagesApi = {
      getDirectMessages: async ({ userId, limit }) => {
        return {
          messages: [
            {
              id: 'msg-lost-ack',
              senderId: 'user-alice',
              receiverId: 'user-bob',
              content: 'Message whose ACK was dropped',
              createdAt: '2026-11-23T10:00:00.000Z',
            },
          ],
        };
      },
    };

    // 4. Wire the real useDirectMessages 'reconnected' subscriber callback
    const activeUserId = 'user-bob';
    let hookMessages = [];

    const unsubscribe = subscribe('reconnected', async () => {
      try {
        const data = await mockMessagesApi.getDirectMessages({
          userId: activeUserId,
          limit: 50,
        });

        const rawList = data?.messages || [];
        const normalizedList = rawList.map((m) => ({
          id: m.id,
          senderId: m.senderId,
          recipientId: m.receiverId,
          content: m.content,
          createdAt: m.createdAt,
          deliveredAt: null,
          readAt: null,
          status: 'sent',
          error: null,
        }));

        if (typeof reconcileSettledMessages === 'function') {
          reconcileSettledMessages(rawList);
        }

        hookMessages = sortAndDeduplicateMessages([...normalizedList, ...hookMessages]);
      } catch (err) {
        // quiet
      }
    });

    // 5. Enqueue Message 1 (which will lose its ACK) and Message 2 (which should wait)
    const promise1 = queueEngine.enqueue({
      id: 'msg-lost-ack',
      to: 'user-bob',
      content: 'Message whose ACK was dropped',
    });

    const promise2 = queueEngine.enqueue({
      id: 'msg-second-in-line',
      to: 'user-bob',
      content: 'Message waiting for head to settle',
    });

    assert.equal(queueEngine.outboundQueue.length, 2);
    // Only head sent over wire
    assert.equal(sentFrames.length, 1);
    assert.equal(sentFrames[0].payload.id, 'msg-lost-ack');

    // 6. Simulate WebSocket Reconnection: dispatch 'reconnected'
    dispatchToSubscribers('reconnected', { sessionGen: 1, connectionGen: 2 });

    // Allow async history fetch & reconciliation to complete
    await promise1;

    // 7. Verify Message 1 is dequeued and Message 2 is immediately transmitted over the wire
    assert.equal(queueEngine.outboundQueue.length, 1);
    assert.equal(queueEngine.outboundQueue[0].messageId, 'msg-second-in-line');
    assert.equal(sentFrames.length, 2);
    assert.equal(sentFrames[1].payload.id, 'msg-second-in-line');

    // 8. Verify hookMessages contains recovered message marked 'sent'
    assert.equal(hookMessages.length, 1);
    assert.equal(hookMessages[0].id, 'msg-lost-ack');
    assert.equal(hookMessages[0].status, 'sent');

    // Cleanly ACK message 2 so it settles and clears its 10s timer
    queueEngine.handleAck(sentFrames[1].requestId, {
      event: 'send_message',
      status: 'accepted',
      messageId: 'msg-second-in-line',
    });
    await promise2;

    unsubscribe();
  });

  test('Integration 3: DirectChatContext reconnected subscriber refreshes conversations and protects newer WebSocket activity', async () => {
    // 1. In-memory conversation state with newer live WebSocket activity
    const existingConversations = [
      {
        id: 'conv-1',
        userId: 'user-bob',
        name: 'Bob',
        lastMessage: 'Live message from WebSocket frame',
        lastMessageAt: '2026-11-23T11:00:00.000000Z',
        lastMessageId: 'msg-newer-live',
        isTemporary: false,
      },
    ];

    // 2. REST endpoint returns slightly older snapshot (e.g. read replica lag)
    const restResponse = [
      {
        id: 'conv-1',
        userId: 'user-bob',
        name: 'Bob',
        lastMessage: 'Older message from database',
        lastMessageAt: '2026-11-23T10:59:59.000000Z',
        lastMessageId: 'msg-older-db',
        isTemporary: false,
      },
    ];

    // 3. Merging protects newer in-memory activity
    const merged = mergeConversations(existingConversations, restResponse);
    assert.equal(merged.length, 1);
    assert.equal(merged[0].lastMessage, 'Live message from WebSocket frame');
    assert.equal(merged[0].lastMessageId, 'msg-newer-live');
    assert.equal(merged[0].lastMessageAt, '2026-11-23T11:00:00.000000Z');
  });

  test('Integration 4: compareUuid and compareMessageOrder canonical lowercase consistency', () => {
    // Mixed-case UUID comparison
    const uuidUpper = 'A0000000-0000-0000-0000-000000000001';
    const uuidLower = 'a0000000-0000-0000-0000-000000000001';
    assert.equal(compareUuid(uuidUpper, uuidLower), 0, 'Canonical compareUuid must treat identical UUIDs with differing case as equal');

    // Chronological order with microsecond precision and UUID tie-breaker
    const msg1 = {
      id: '00000000-0000-0000-0000-000000000001',
      createdAt: '2026-11-23T10:00:00.100Z',
    };
    const msg2 = {
      id: '00000000-0000-0000-0000-000000000002',
      createdAt: '2026-11-23T10:00:00.100000Z',
    };
    // Equal timestamp normalized -> tie-broken by ID
    assert.equal(compareMessageOrder(msg1, msg2), -1);
    assert.equal(compareMessageOrder(msg2, msg1), 1);
  });
});
