import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

describe('FE-008 User Presence Lifecycle, Snapshots & Isolation', () => {
  let sessionGen;
  let connectionGen;
  let activeConnectionGen;
  let onlineUserIds;
  let hasSnapshot;
  let pendingDeltas;

  beforeEach(() => {
    sessionGen = 1;
    connectionGen = 1;
    activeConnectionGen = 1;
    onlineUserIds = new Set();
    hasSnapshot = false;
    pendingDeltas = [];
  });

  // Reusable dispatcher simulating PresenceContext's event logic
  function handlePresenceFrame(type, payload, meta) {
    if (
      !meta ||
      meta.connectionGen !== activeConnectionGen ||
      meta.sessionGen !== sessionGen ||
      activeConnectionGen === null
    ) {
      return; // Discard: obsolete, closed, or wrong account
    }

    if (type === 'online_users') {
      if (hasSnapshot) return; // Suppress duplicate or late snapshot
      hasSnapshot = true;
      const initialUsers = Array.isArray(payload?.users) ? payload.users : [];
      onlineUserIds = new Set(initialUsers);

      for (const delta of pendingDeltas) {
        if (delta.type === 'online') {
          onlineUserIds.add(delta.userId);
        } else if (delta.type === 'offline') {
          onlineUserIds.delete(delta.userId);
        }
      }
      pendingDeltas = [];
      return;
    }

    if (type === 'online') {
      const userId = payload?.userId;
      if (!userId) return;
      if (!hasSnapshot) {
        pendingDeltas.push({ type: 'online', userId });
      } else {
        onlineUserIds.add(userId);
      }
      return;
    }

    if (type === 'offline') {
      const userId = payload?.userId;
      if (!userId) return;
      if (!hasSnapshot) {
        pendingDeltas.push({ type: 'offline', userId });
      } else {
        onlineUserIds.delete(userId);
      }
      return;
    }
  }

  test('Presence 1: online_users snapshot initializes presence set', () => {
    handlePresenceFrame('online_users', { users: ['user-alice', 'user-bob', 'user-charlie'] }, { sessionGen: 1, connectionGen: 1 });
    assert.equal(onlineUserIds.size, 3);
    assert.equal(onlineUserIds.has('user-alice'), true);
    assert.equal(onlineUserIds.has('user-bob'), true);
    assert.equal(onlineUserIds.has('user-charlie'), true);
    assert.equal(onlineUserIds.has('user-david'), false);
    assert.equal(hasSnapshot, true);
  });

  test('Presence 2: Real-time online transition adds user to presence set', () => {
    handlePresenceFrame('online_users', { users: ['user-alice'] }, { sessionGen: 1, connectionGen: 1 });
    assert.equal(onlineUserIds.has('user-bob'), false);

    handlePresenceFrame('online', { userId: 'user-bob' }, { sessionGen: 1, connectionGen: 1 });
    assert.equal(onlineUserIds.has('user-bob'), true);
    assert.equal(onlineUserIds.size, 2);
  });

  test('Presence 3: Real-time offline transition removes user from presence set', () => {
    handlePresenceFrame('online_users', { users: ['user-alice', 'user-bob'] }, { sessionGen: 1, connectionGen: 1 });
    assert.equal(onlineUserIds.has('user-bob'), true);

    handlePresenceFrame('offline', { userId: 'user-bob' }, { sessionGen: 1, connectionGen: 1 });
    assert.equal(onlineUserIds.has('user-bob'), false);
    assert.equal(onlineUserIds.has('user-alice'), true);
    assert.equal(onlineUserIds.size, 1);
  });

  test('Presence 4: Delta buffering: online and offline frames arriving before snapshot are replayed cleanly', () => {
    // Delta 1 arrives before snapshot: user-dave goes online
    handlePresenceFrame('online', { userId: 'user-dave' }, { sessionGen: 1, connectionGen: 1 });
    // Delta 2 arrives before snapshot: user-bob goes offline
    handlePresenceFrame('offline', { userId: 'user-bob' }, { sessionGen: 1, connectionGen: 1 });

    assert.equal(hasSnapshot, false);
    assert.equal(pendingDeltas.length, 2);
    assert.equal(onlineUserIds.size, 0);

    // Snapshot arrives with initial users [alice, bob, charlie]
    handlePresenceFrame('online_users', { users: ['user-alice', 'user-bob', 'user-charlie'] }, { sessionGen: 1, connectionGen: 1 });

    assert.equal(hasSnapshot, true);
    assert.equal(pendingDeltas.length, 0);
    // After replaying deltas: bob was removed, dave was added
    assert.equal(onlineUserIds.has('user-alice'), true);
    assert.equal(onlineUserIds.has('user-bob'), false); // removed by pre-snapshot delta
    assert.equal(onlineUserIds.has('user-charlie'), true);
    assert.equal(onlineUserIds.has('user-dave'), true); // added by pre-snapshot delta
    assert.equal(onlineUserIds.size, 3);
  });

  test('Presence 5: Stale duplicate snapshot arriving after initialization is suppressed', () => {
    handlePresenceFrame('online_users', { users: ['user-alice'] }, { sessionGen: 1, connectionGen: 1 });
    handlePresenceFrame('online', { userId: 'user-bob' }, { sessionGen: 1, connectionGen: 1 });
    assert.equal(onlineUserIds.size, 2);

    // Stale or duplicate snapshot arriving later with only ['user-alice']
    handlePresenceFrame('online_users', { users: ['user-alice'] }, { sessionGen: 1, connectionGen: 1 });

    // Must NOT regress state to only alice
    assert.equal(onlineUserIds.has('user-bob'), true);
    assert.equal(onlineUserIds.size, 2);
  });

  test('Presence 6: Connection generation isolation: events from obsolete socket connection are discarded', () => {
    handlePresenceFrame('online_users', { users: ['user-alice'] }, { sessionGen: 1, connectionGen: 1 });

    // Socket 1 drops and Socket 2 connects
    connectionGen = 2;
    activeConnectionGen = 2;
    onlineUserIds = new Set();
    hasSnapshot = false;

    // Delayed callback from Socket 1 (connectionGen: 1) arrives
    handlePresenceFrame('online', { userId: 'user-stale' }, { sessionGen: 1, connectionGen: 1 });
    assert.equal(onlineUserIds.has('user-stale'), false);
    assert.equal(pendingDeltas.length, 0); // Not even buffered for socket 2

    // Legitimate Socket 2 snapshot arrives
    handlePresenceFrame('online_users', { users: ['user-carol'] }, { sessionGen: 1, connectionGen: 2 });
    assert.equal(onlineUserIds.has('user-carol'), true);
    assert.equal(onlineUserIds.has('user-stale'), false);
  });

  test('Presence 7: Closed socket frame rejection: events arriving after socket close (activeConnectionGen === null) are dropped', () => {
    handlePresenceFrame('online_users', { users: ['user-alice'] }, { sessionGen: 1, connectionGen: 1 });

    // Socket closes: activeConnectionGen becomes null synchronously
    activeConnectionGen = null;

    handlePresenceFrame('online', { userId: 'user-eve' }, { sessionGen: 1, connectionGen: 1 });
    assert.equal(onlineUserIds.has('user-eve'), false);
  });

  test('Presence 8: Account switch isolation: changing sessionGen immediately invalidates presence and old account callbacks', () => {
    handlePresenceFrame('online_users', { users: ['user-alice', 'user-bob'] }, { sessionGen: 1, connectionGen: 1 });
    assert.equal(onlineUserIds.size, 2);

    // Account switch occurs: sessionGen increments, presence resets to empty
    sessionGen = 2;
    onlineUserIds = new Set();
    hasSnapshot = false;
    pendingDeltas = [];

    // Stale callback for old account (sessionGen: 1)
    handlePresenceFrame('online', { userId: 'user-alice' }, { sessionGen: 1, connectionGen: 1 });
    assert.equal(onlineUserIds.size, 0);

    // Fresh snapshot for new account (sessionGen: 2)
    handlePresenceFrame('online_users', { users: ['user-new-contact'] }, { sessionGen: 2, connectionGen: 1 });
    assert.equal(onlineUserIds.has('user-new-contact'), true);
    assert.equal(onlineUserIds.size, 1);
  });

  test('Presence 9: Idempotency of duplicate online and offline frames', () => {
    handlePresenceFrame('online_users', { users: ['user-alice'] }, { sessionGen: 1, connectionGen: 1 });

    // Duplicate online
    handlePresenceFrame('online', { userId: 'user-bob' }, { sessionGen: 1, connectionGen: 1 });
    handlePresenceFrame('online', { userId: 'user-bob' }, { sessionGen: 1, connectionGen: 1 });
    assert.equal(onlineUserIds.size, 2);

    // Duplicate offline
    handlePresenceFrame('offline', { userId: 'user-bob' }, { sessionGen: 1, connectionGen: 1 });
    handlePresenceFrame('offline', { userId: 'user-bob' }, { sessionGen: 1, connectionGen: 1 });
    assert.equal(onlineUserIds.size, 1);
  });
});
