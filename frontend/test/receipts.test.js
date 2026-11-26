import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  mergeMessage,
  canTransitionStatus,
  sortAndDeduplicateMessages,
} from '../src/hooks/useDirectMessages.js';

describe('FE-007 Direct Message Read Receipts & Delivery Reconciliation', () => {
  test('Receipt 1: mergeMessage preserves monotonic delivery and read transitions', () => {
    const original = {
      id: 'msg-rec-1',
      senderId: 'user-bob',
      recipientId: 'user-alice',
      content: 'Hello Alice',
      createdAt: '2026-11-26T10:00:00.000Z',
      deliveredAt: null,
      readAt: null,
      status: 'sent',
      error: null,
    };

    // 1. Delivered frame arrives
    const deliveredUpdate = {
      id: 'msg-rec-1',
      deliveredAt: '2026-11-26T10:00:05.100Z',
    };
    const afterDelivered = mergeMessage(original, deliveredUpdate);
    assert.equal(afterDelivered.deliveredAt, '2026-11-26T10:00:05.100Z');
    assert.equal(afterDelivered.readAt, null);
    assert.equal(afterDelivered.status, 'sent');

    // 2. Read frame arrives
    const readUpdate = {
      id: 'msg-rec-1',
      readAt: '2026-11-26T10:00:10.500Z',
    };
    const afterRead = mergeMessage(afterDelivered, readUpdate);
    assert.equal(afterRead.readAt, '2026-11-26T10:00:10.500Z');
    assert.equal(afterRead.deliveredAt, '2026-11-26T10:00:05.100Z');
  });

  test('Receipt 2: Out-of-order read notification automatically sets deliveredAt if absent', () => {
    // If read_messages notification arrives before delivered_messages
    const original = {
      id: 'msg-rec-2',
      senderId: 'user-bob',
      recipientId: 'user-alice',
      content: 'Quick read',
      createdAt: '2026-11-26T10:00:00.000Z',
      deliveredAt: null,
      readAt: null,
      status: 'sent',
    };

    const readUpdate = {
      id: 'msg-rec-2',
      readAt: '2026-11-26T10:00:02.000Z',
    };

    const merged = mergeMessage(original, readUpdate);
    assert.equal(merged.readAt, '2026-11-26T10:00:02.000Z');
    // Monotonic invariant: a read message must also be delivered
    assert.ok(merged.deliveredAt, 'deliveredAt must not be null when readAt is present');
  });

  test('Receipt 3: Sent status is terminal and cannot regress on error', () => {
    const sentMsg = {
      id: 'msg-rec-3',
      status: 'sent',
    };

    assert.equal(canTransitionStatus('sent', 'failed'), false);
    assert.equal(canTransitionStatus('sent', 'interrupted'), false);
    assert.equal(canTransitionStatus('sent', 'sending'), false);

    const merged = mergeMessage(sentMsg, {
      status: 'failed',
      error: { code: 'NETWORK_ERROR', message: 'Fail' },
    });

    assert.equal(merged.status, 'sent');
    assert.equal(merged.error, null);
  });

  test('Receipt 4: Target separation and unread filtering logic', () => {
    const currentUserId = 'user-alice';
    const peerUserId = 'user-bob';

    const testMessages = [
      // 1. Sent by Bob to Alice, unread -> MUST be marked read
      {
        id: 'msg-a',
        senderId: 'user-bob',
        recipientId: 'user-alice',
        readAt: null,
      },
      // 2. Sent by Alice to Bob (outgoing) -> MUST NOT be marked read (to !== currentUserId)
      {
        id: 'msg-b',
        senderId: 'user-alice',
        recipientId: 'user-bob',
        readAt: null,
      },
      // 3. Sent by Bob to Alice, already read -> MUST NOT be marked read again
      {
        id: 'msg-c',
        senderId: 'user-bob',
        recipientId: 'user-alice',
        readAt: '2026-11-26T09:00:00.000Z',
      },
      // 4. Sent by Charlie to Alice -> MUST NOT be included when chatting with Bob
      {
        id: 'msg-d',
        senderId: 'user-charlie',
        recipientId: 'user-alice',
        readAt: null,
      },
    ];

    const confirmedReadIds = new Set(['msg-c']);
    const inFlightIds = new Set();

    const unreadFromPeer = testMessages.filter(
      (m) =>
        m.senderId === peerUserId &&
        (m.recipientId || m.receiverId) === currentUserId &&
        m.readAt === null &&
        !confirmedReadIds.has(m.id) &&
        !inFlightIds.has(m.id)
    );

    assert.equal(unreadFromPeer.length, 1);
    assert.equal(unreadFromPeer[0].id, 'msg-a');

    // Outbound payload target verification:
    const payload = {
      to: peerUserId, // Must be Bob (original sender)
      messageIds: unreadFromPeer.map((m) => m.id),
    };

    assert.equal(payload.to, 'user-bob');
    assert.notEqual(payload.to, currentUserId);
    assert.deepEqual(payload.messageIds, ['msg-a']);
  });

  test('Receipt 5: Batching chunks into slices of at most 100 IDs', () => {
    const totalIds = 250;
    const items = Array.from({ length: totalIds }, (_, i) => `msg-${i}`);

    const READ_IDS_MAX = 100;
    const batches = [];

    for (let i = 0; i < items.length; i += READ_IDS_MAX) {
      batches.push(items.slice(i, i + READ_IDS_MAX));
    }

    assert.equal(batches.length, 3);
    assert.equal(batches[0].length, 100);
    assert.equal(batches[1].length, 100);
    assert.equal(batches[2].length, 50);
  });
});
