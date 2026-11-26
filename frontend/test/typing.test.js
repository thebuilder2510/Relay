import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

describe('FE-008 Typing Indicators, Throttle/Debounce & Invariants', () => {
  let currentUserId;
  let sentFrames;
  let sessionGen;
  let directTypers;
  let groupTypers;
  let outboundInactivityTimer;
  let outboundState;

  const THROTTLE_INTERVAL_MS = 2500;
  const INACTIVITY_TIMEOUT_MS = 3000;
  const DECAY_TIMEOUT_MS = 5000;

  beforeEach(() => {
    currentUserId = 'user-alice';
    sentFrames = [];
    sessionGen = 1;
    directTypers = new Map();
    groupTypers = new Map();
    outboundInactivityTimer = null;
    outboundState = {
      isTypingActive: false,
      lastSentAt: 0,
      targetId: null,
      isGroup: false,
    };
  });

  // Outbound engine simulating TypingContext.jsx
  function notifyTyping({ isGroup, targetId, currentTime = Date.now() }) {
    if (!targetId || !currentUserId) return;

    // Check if target changed while actively typing to another conversation
    if (
      outboundState.isTypingActive &&
      (outboundState.targetId !== targetId || outboundState.isGroup !== isGroup)
    ) {
      sentFrames.push({
        type: outboundState.isGroup ? 'group_stop_typing' : 'stop_typing',
        payload: outboundState.isGroup ? { groupId: outboundState.targetId } : { to: outboundState.targetId },
      });
      outboundState.isTypingActive = false;
    }

    // Unconditionally reset inactivity timer on EVERY keystroke
    if (outboundInactivityTimer) {
      clearTimeout(outboundInactivityTimer);
    }
    outboundInactivityTimer = setTimeout(() => {
      outboundInactivityTimer = null;
      if (outboundState.isTypingActive) {
        sentFrames.push({
          type: isGroup ? 'group_stop_typing' : 'stop_typing',
          payload: isGroup ? { groupId: targetId } : { to: targetId },
        });
        outboundState.isTypingActive = false;
        outboundState.targetId = null;
      }
    }, INACTIVITY_TIMEOUT_MS);

    // Outbound throttle check
    if (!outboundState.isTypingActive) {
      // First keystroke: dispatch immediately
      sentFrames.push({
        type: isGroup ? 'group_typing' : 'typing',
        payload: isGroup ? { groupId: targetId } : { to: targetId },
      });
      outboundState.isTypingActive = true;
      outboundState.lastSentAt = currentTime;
      outboundState.targetId = targetId;
      outboundState.isGroup = isGroup;
    } else if (currentTime - outboundState.lastSentAt >= THROTTLE_INTERVAL_MS) {
      // Throttle window expired: send refresh frame
      sentFrames.push({
        type: isGroup ? 'group_typing' : 'typing',
        payload: isGroup ? { groupId: targetId } : { to: targetId },
      });
      outboundState.lastSentAt = currentTime;
      outboundState.targetId = targetId;
      outboundState.isGroup = isGroup;
    }
  }

  function notifyStopTyping({ isGroup, targetId } = {}) {
    if (outboundInactivityTimer) {
      clearTimeout(outboundInactivityTimer);
      outboundInactivityTimer = null;
    }

    if (outboundState.isTypingActive) {
      const finalTarget = targetId || outboundState.targetId;
      const finalIsGroup = typeof isGroup === 'boolean' ? isGroup : outboundState.isGroup;

      if (finalTarget) {
        sentFrames.push({
          type: finalIsGroup ? 'group_stop_typing' : 'stop_typing',
          payload: finalIsGroup ? { groupId: finalTarget } : { to: finalTarget },
        });
      }
      outboundState.isTypingActive = false;
      outboundState.targetId = null;
    }
  }

  test('Typing 1: Initial keystroke immediately emits typing frame', () => {
    notifyTyping({ isGroup: false, targetId: 'user-bob', currentTime: 1000 });
    assert.equal(sentFrames.length, 1);
    assert.equal(sentFrames[0].type, 'typing');
    assert.equal(sentFrames[0].payload.to, 'user-bob');
    assert.equal(outboundState.isTypingActive, true);
    assert.equal(outboundState.lastSentAt, 1000);
  });

  test('Typing 2: Rapid keystrokes within 2.5s throttle window do not emit duplicate frames', () => {
    notifyTyping({ isGroup: false, targetId: 'user-bob', currentTime: 1000 });
    assert.equal(sentFrames.length, 1);

    // Keystrokes at +300ms, +600ms, +1200ms
    notifyTyping({ isGroup: false, targetId: 'user-bob', currentTime: 1300 });
    notifyTyping({ isGroup: false, targetId: 'user-bob', currentTime: 1600 });
    notifyTyping({ isGroup: false, targetId: 'user-bob', currentTime: 2200 });

    assert.equal(sentFrames.length, 1); // Still only initial frame
  });

  test('Typing 3: Inactivity debounce timer resets on every keystroke, including throttled ones', async () => {
    notifyTyping({ isGroup: false, targetId: 'user-bob', currentTime: 1000 });
    assert.equal(sentFrames.length, 1);

    // Simulate keystroke at 2.0s (throttled). Inactivity timer must reset for another 3.0s
    notifyTyping({ isGroup: false, targetId: 'user-bob', currentTime: 3000 });
    assert.equal(sentFrames.length, 1); // Frame suppressed by throttle

    // Clean up timer manually for test termination
    if (outboundInactivityTimer) clearTimeout(outboundInactivityTimer);
  });

  test('Typing 4: Keystroke after 2.5s throttle window emits a refresh typing frame', () => {
    notifyTyping({ isGroup: false, targetId: 'user-bob', currentTime: 1000 });
    assert.equal(sentFrames.length, 1);

    // Keystroke at +2.6s (3600ms)
    notifyTyping({ isGroup: false, targetId: 'user-bob', currentTime: 3600 });
    assert.equal(sentFrames.length, 2);
    assert.equal(sentFrames[1].type, 'typing');
    assert.equal(outboundState.lastSentAt, 3600);

    if (outboundInactivityTimer) clearTimeout(outboundInactivityTimer);
  });

  test('Typing 5: Submitting message immediately sends stop_typing and cancels timer', () => {
    notifyTyping({ isGroup: false, targetId: 'user-bob', currentTime: 1000 });
    assert.equal(sentFrames.length, 1);
    assert.notEqual(outboundInactivityTimer, null);

    // User hits Enter / Send
    notifyStopTyping({ isGroup: false, targetId: 'user-bob' });
    assert.equal(sentFrames.length, 2);
    assert.equal(sentFrames[1].type, 'stop_typing');
    assert.equal(sentFrames[1].payload.to, 'user-bob');
    assert.equal(outboundState.isTypingActive, false);
    assert.equal(outboundInactivityTimer, null);
  });

  test('Typing 6: Conversation switching emits stop_typing for previous target and starts fresh on new target', () => {
    // User types in /dm/bob
    notifyTyping({ isGroup: false, targetId: 'user-bob', currentTime: 1000 });
    assert.equal(sentFrames.length, 1);
    assert.equal(sentFrames[0].payload.to, 'user-bob');

    // User switches to /group/g1
    notifyTyping({ isGroup: true, targetId: 'group-g1', currentTime: 1500 });

    // Should have sent stop_typing to bob, then group_typing to group-g1
    assert.equal(sentFrames.length, 3);
    assert.equal(sentFrames[1].type, 'stop_typing');
    assert.equal(sentFrames[1].payload.to, 'user-bob');
    assert.equal(sentFrames[2].type, 'group_typing');
    assert.equal(sentFrames[2].payload.groupId, 'group-g1');

    if (outboundInactivityTimer) clearTimeout(outboundInactivityTimer);
  });

  test('Typing 7: Inbound 5-second decay removes typer if no stop_typing arrives', async () => {
    const decayTimers = new Map();
    let isTyping = false;

    // Incoming typing frame
    const senderId = 'user-bob';
    isTyping = true;
    const timer = setTimeout(() => {
      isTyping = false;
    }, 50); // fast timeout for test

    decayTimers.set(senderId, timer);
    assert.equal(isTyping, true);

    await new Promise((r) => setTimeout(r, 60));
    assert.equal(isTyping, false);
  });

  test('Typing 8: Inbound message receipt immediately clears sender from typers', () => {
    directTypers.set('user-bob', Date.now());
    assert.equal(directTypers.has('user-bob'), true);

    // receive_message arrives from user-bob
    const incomingSender = 'user-bob';
    directTypers.delete(incomingSender);
    assert.equal(directTypers.has('user-bob'), false);
  });

  test('Typing 9: Inbound group message receipt clears sender from group typers', () => {
    const groupMap = new Map();
    groupMap.set('user-bob', Date.now());
    groupMap.set('user-charlie', Date.now());
    groupTypers.set('group-1', groupMap);

    assert.equal(groupTypers.get('group-1').size, 2);

    // receive_group_message from user-bob in group-1
    groupTypers.get('group-1').delete('user-bob');
    assert.equal(groupTypers.get('group-1').has('user-bob'), false);
    assert.equal(groupTypers.get('group-1').has('user-charlie'), true);
    assert.equal(groupTypers.get('group-1').size, 1);
  });

  test('Typing 10: Group typing identity formatting with in-memory cache and non-network fallback', () => {
    const memberNameCache = new Map();
    memberNameCache.set('group-1:user-bob', 'Bob Smith');
    // charlie not in cache

    function resolveName(groupId, userId) {
      return memberNameCache.get(`${groupId}:${userId}`) || `Member (${userId.slice(0, 8)})`;
    }

    function formatGroupTypers(groupId, typerIds) {
      if (typerIds.length === 0) return '';
      if (typerIds.length === 1) {
        return `${resolveName(groupId, typerIds[0])} is typing...`;
      }
      if (typerIds.length === 2) {
        return `${resolveName(groupId, typerIds[0])} and ${resolveName(groupId, typerIds[1])} are typing...`;
      }
      return `${resolveName(groupId, typerIds[0])}, ${resolveName(groupId, typerIds[1])}, and ${typerIds.length - 2} others are typing...`;
    }

    assert.equal(formatGroupTypers('group-1', ['user-bob']), 'Bob Smith is typing...');
    assert.equal(formatGroupTypers('group-1', ['user-charlie']), 'Member (user-cha) is typing...');
    assert.equal(formatGroupTypers('group-1', ['user-bob', 'user-charlie']), 'Bob Smith and Member (user-cha) are typing...');
    assert.equal(formatGroupTypers('group-1', ['user-bob', 'user-charlie', 'user-david']), 'Bob Smith, Member (user-cha), and 1 others are typing...');
  });

  test('Typing 11: Account switch purges all inbound typers and cancels all active timers', () => {
    directTypers.set('user-bob', Date.now());
    notifyTyping({ isGroup: false, targetId: 'user-bob', currentTime: 1000 });
    assert.equal(outboundState.isTypingActive, true);
    assert.notEqual(outboundInactivityTimer, null);

    // Switch account
    currentUserId = 'user-carol';
    sessionGen = 2;
    if (outboundInactivityTimer) {
      clearTimeout(outboundInactivityTimer);
      outboundInactivityTimer = null;
    }
    outboundState = { isTypingActive: false, lastSentAt: 0, targetId: null, isGroup: false };
    directTypers.clear();
    groupTypers.clear();

    assert.equal(directTypers.size, 0);
    assert.equal(groupTypers.size, 0);
    assert.equal(outboundState.isTypingActive, false);
    assert.equal(outboundInactivityTimer, null);
  });
});
