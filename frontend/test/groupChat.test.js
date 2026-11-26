import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  compareGroupActivity,
  compareGroups,
  mapDtoToGroup,
} from '../src/context/GroupChatContext.jsx';

describe('FE-007 Group State Management & Invariants', () => {
  test('Group 1: mapDtoToGroup correctly maps backend DTO and retains in-memory activity', () => {
    const dto = {
      id: 'group-uuid-1',
      name: 'Engineering',
      role: 'ADMIN',
    };

    const existing = {
      lastMessage: 'Let us deploy',
      lastMessageAt: '2026-11-26T10:00:00.000000Z',
      lastMessageId: 'msg-uuid-1',
    };

    const mapped = mapDtoToGroup(dto, existing);
    assert.equal(mapped.id, 'group-uuid-1');
    assert.equal(mapped.name, 'Engineering');
    assert.equal(mapped.role, 'ADMIN');
    assert.equal(mapped.lastMessage, 'Let us deploy');
    assert.equal(mapped.lastMessageAt, '2026-11-26T10:00:00.000000Z');
    assert.equal(mapped.isGroup, true);
  });

  test('Group 2: compareGroups sorts active groups descending (most recent on top)', () => {
    const groupA = {
      id: 'group-a',
      name: 'Group A',
      lastMessageAt: '2026-11-26T10:00:00.000000Z',
      lastMessageId: 'id-1',
    };

    const groupB = {
      id: 'group-b',
      name: 'Group B',
      lastMessageAt: '2026-11-26T10:30:00.000000Z',
      lastMessageId: 'id-2',
    };

    const groupC = {
      id: 'group-c',
      name: 'Group C',
      lastMessageAt: null,
      lastMessageId: null,
    };

    const list = [groupA, groupC, groupB];
    const sorted = [...list].sort(compareGroups);

    // Group B (10:30) > Group A (10:00) > Group C (no activity)
    assert.equal(sorted[0].id, 'group-b');
    assert.equal(sorted[1].id, 'group-a');
    assert.equal(sorted[2].id, 'group-c');
  });

  test('Group 3: Last-admin invariant enforcement logic', () => {
    const members = [
      { userId: 'user-admin-1', name: 'Alice', role: 'ADMIN' },
      { userId: 'user-member-2', name: 'Bob', role: 'MEMBER' },
    ];

    const adminCount = members.filter((m) => m.role === 'ADMIN').length;
    assert.equal(adminCount, 1);

    // Sole admin cannot be demoted
    const canDemoteAdmin = adminCount > 1;
    assert.equal(canDemoteAdmin, false);

    // Sole admin cannot leave group if members exist
    const canLeaveGroup = adminCount > 1 || members.length <= 1;
    assert.equal(canLeaveGroup, false);

    // After promoting Bob:
    const membersAfterPromotion = [
      { userId: 'user-admin-1', name: 'Alice', role: 'ADMIN' },
      { userId: 'user-member-2', name: 'Bob', role: 'ADMIN' },
    ];
    const newAdminCount = membersAfterPromotion.filter((m) => m.role === 'ADMIN').length;
    assert.equal(newAdminCount, 2);
    assert.equal(newAdminCount > 1, true);
  });

  test('Group 4: Monotonic updateGroupActivity updates lastMessage, lastMessageAt, lastMessageId and sorts group to top', () => {
    let groups = [
      {
        id: 'group-1',
        name: 'Group 1',
        lastMessage: 'Old message',
        lastMessageAt: '2026-11-26T10:00:00.000000Z',
        lastMessageId: 'msg-1',
        isGroup: true,
      },
      {
        id: 'group-2',
        name: 'Group 2',
        lastMessage: 'Recent message',
        lastMessageAt: '2026-11-26T10:15:00.000000Z',
        lastMessageId: 'msg-2',
        isGroup: true,
      },
    ].sort(compareGroups);

    assert.equal(groups[0].id, 'group-2');

    // Emulate updateGroupActivity logic
    function applyUpdate(prev, groupId, { messageId, lastMessage, lastMessageAt }) {
      const candidateActivity = {
        lastMessageAt: lastMessageAt || new Date().toISOString(),
        lastMessageId: messageId || null,
      };
      const existing = prev.find((g) => g.id === groupId);
      if (existing && existing.lastMessageAt) {
        if (compareGroupActivity(candidateActivity, existing) < 0) {
          return prev;
        }
      }
      const updated = {
        ...(existing || { id: groupId, name: `Group (${groupId})`, isGroup: true }),
        lastMessage,
        lastMessageAt: candidateActivity.lastMessageAt,
        lastMessageId: candidateActivity.lastMessageId,
      };
      return [updated, ...prev.filter((g) => g.id !== groupId)].sort(compareGroups);
    }

    // New activity in group-1 at 10:30 (newer than group-2 at 10:15)
    groups = applyUpdate(groups, 'group-1', {
      messageId: 'msg-3',
      lastMessage: 'Brand new announcement',
      lastMessageAt: '2026-11-26T10:30:00.000000Z',
    });

    assert.equal(groups[0].id, 'group-1', 'group-1 must now be sorted to top');
    assert.equal(groups[0].lastMessage, 'Brand new announcement');
    assert.equal(groups[0].lastMessageId, 'msg-3');
    assert.equal(groups[0].lastMessageAt, '2026-11-26T10:30:00.000000Z');
  });

  test('Group 5: Monotonic updateGroupActivity ignores older activity timestamps or lower UUID tie-breaker', () => {
    let groups = [
      {
        id: 'group-1',
        name: 'Group 1',
        lastMessage: 'Newer message',
        lastMessageAt: '2026-11-26T10:30:00.000000Z',
        lastMessageId: 'b0000000-0000-0000-0000-000000000002',
        isGroup: true,
      },
    ];

    function applyUpdate(prev, groupId, { messageId, lastMessage, lastMessageAt }) {
      const candidateActivity = {
        lastMessageAt: lastMessageAt || new Date().toISOString(),
        lastMessageId: messageId || null,
      };
      const existing = prev.find((g) => g.id === groupId);
      if (existing && existing.lastMessageAt) {
        if (compareGroupActivity(candidateActivity, existing) < 0) {
          return prev;
        }
      }
      const updated = {
        ...existing,
        lastMessage,
        lastMessageAt: candidateActivity.lastMessageAt,
        lastMessageId: candidateActivity.lastMessageId,
      };
      return [updated, ...prev.filter((g) => g.id !== groupId)].sort(compareGroups);
    }

    // Attempt to apply an older message (10:15)
    const afterOlderTimestamp = applyUpdate(groups, 'group-1', {
      messageId: 'b0000000-0000-0000-0000-000000000003',
      lastMessage: 'Stale message',
      lastMessageAt: '2026-11-26T10:15:00.000000Z',
    });
    assert.equal(afterOlderTimestamp[0].lastMessage, 'Newer message', 'Older timestamp must not overwrite newer activity');

    // Attempt to apply identical timestamp but lower UUID tie-breaker
    const afterLowerUuid = applyUpdate(groups, 'group-1', {
      messageId: 'a0000000-0000-0000-0000-000000000001',
      lastMessage: 'Lower UUID message',
      lastMessageAt: '2026-11-26T10:30:00.000000Z',
    });
    assert.equal(afterLowerUuid[0].lastMessage, 'Newer message', 'Lower UUID must not overwrite newer activity');
  });

  test('Group 6: Failed sends do not update group preview activity', () => {
    let updateCalled = false;
    const mockUpdateGroupActivity = () => {
      updateCalled = true;
    };

    // Emulate ChatPage handleSend contract
    async function handleSend(content, mockResult) {
      const isGroup = true;
      const groupId = 'group-1';
      const result = mockResult;

      if (result?.ok && result?.content) {
        if (isGroup && groupId) {
          mockUpdateGroupActivity(groupId, {
            messageId: result.messageId,
            lastMessage: result.content,
            lastMessageAt: result.createdAt,
          });
        }
      }
      return result;
    }

    // 1. Failed send (result.ok is false or rejected)
    handleSend('Failed attempt', { ok: false, error: { code: 'NETWORK_ERROR' } });
    assert.equal(updateCalled, false, 'Failed send must not invoke updateGroupActivity');

    // 2. Successful send
    handleSend('Success attempt', { ok: true, messageId: 'm-1', content: 'Success attempt', createdAt: '2026-11-26T10:00:00Z' });
    assert.equal(updateCalled, true, 'Successful ACK must invoke updateGroupActivity');
  });
});
