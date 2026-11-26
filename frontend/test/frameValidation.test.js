import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createFifoQueueEngine } from '../src/context/fifoQueueEngine.js';

describe('FE-008 WebSocket Inbound Frame Validation & Socket Liveness', () => {
  let sessionGenRef;
  let connectionGenRef;
  let activeConnectionGenRef;
  let wsRef;
  let queueEngine;
  let dispatchedEvents;
  let ackHandledRequests;

  function dispatchToSubscribers(type, payload, requestId, meta) {
    dispatchedEvents.push({ type, payload, requestId, meta });
  }

  // Factory creating the exact onmessage handler implemented in WebSocketContext.jsx
  function createMessageHandler(ws, socketSessionGen, socketConnGen) {
    return (event) => {
      // Receiving socket validity check: must belong to the active, open socket
      if (
        socketSessionGen !== sessionGenRef.current ||
        socketConnGen !== activeConnectionGenRef.current ||
        wsRef.current !== ws ||
        ws.readyState !== 1 // WebSocket.OPEN
      ) {
        return;
      }

      try {
        const data = JSON.parse(event.data);
        if (!data || typeof data !== 'object') return;
        const { type, requestId, payload } = data;

        if (type === 'ack' && requestId) {
          queueEngine.handleAck(requestId, payload);
        } else if (type === 'error' && requestId) {
          queueEngine.handleError(requestId, payload);
        }

        const meta = {
          sessionGen: socketSessionGen,
          connectionGen: socketConnGen,
        };
        dispatchToSubscribers(type, payload, requestId, meta);
      } catch (err) {
        // Discard unparseable frames
      }
    };
  }

  beforeEach(() => {
    sessionGenRef = { current: 1 };
    connectionGenRef = { current: 1 };
    activeConnectionGenRef = { current: 1 };
    dispatchedEvents = [];
    ackHandledRequests = [];

    queueEngine = {
      handleAck: (requestId, payload) => {
        ackHandledRequests.push({ requestId, payload });
      },
      handleError: (requestId, payload) => {},
    };

    wsRef = { current: null };
  });

  test('Test 1: Active socket processes valid messages and ACKs reach queueEngine', () => {
    const ws = { readyState: 1 }; // WebSocket.OPEN
    wsRef.current = ws;
    activeConnectionGenRef.current = 1;

    const onmessage = createMessageHandler(ws, 1, 1);

    // 1. Send ACK frame
    onmessage({
      data: JSON.stringify({
        type: 'ack',
        requestId: 'req-active-1',
        payload: { id: 'msg-1' },
      }),
    });

    assert.equal(ackHandledRequests.length, 1, 'ACK should reach queueEngine.handleAck');
    assert.equal(ackHandledRequests[0].requestId, 'req-active-1');
    assert.equal(dispatchedEvents.length, 1, 'ACK should be dispatched to subscribers');
    assert.equal(dispatchedEvents[0].meta.connectionGen, 1);
    assert.equal(dispatchedEvents[0].meta.sessionGen, 1);

    // 2. Send incoming chat message frame
    onmessage({
      data: JSON.stringify({
        type: 'receive_message',
        payload: { id: 'msg-inbound', content: 'Hello active' },
      }),
    });

    assert.equal(dispatchedEvents.length, 2);
    assert.equal(dispatchedEvents[1].type, 'receive_message');
    assert.equal(dispatchedEvents[1].payload.content, 'Hello active');
  });

  test('Test 2: Closed socket rejects frames - neither ACK handling nor subscriber dispatch occurs', () => {
    const ws = { readyState: 3 }; // WebSocket.CLOSED
    // Socket was active (connGen=1), but has closed
    wsRef.current = null;
    activeConnectionGenRef.current = null;
    connectionGenRef.current = 1; // Unchanged during backoff

    const onmessage = createMessageHandler(ws, 1, 1);

    onmessage({
      data: JSON.stringify({
        type: 'ack',
        requestId: 'req-closed-1',
        payload: { id: 'msg-closed' },
      }),
    });

    onmessage({
      data: JSON.stringify({
        type: 'receive_message',
        payload: { id: 'msg-delayed', content: 'From the dead' },
      }),
    });

    assert.equal(ackHandledRequests.length, 0, 'No ACK must reach queueEngine after socket closure');
    assert.equal(dispatchedEvents.length, 0, 'No events must be dispatched from a closed socket');
  });

  test('Test 3: Non-open socket (CLOSING or CLOSED) rejects incoming frames', () => {
    const wsClosing = { readyState: 2 }; // WebSocket.CLOSING
    wsRef.current = wsClosing;
    activeConnectionGenRef.current = 1;

    const onmessageClosing = createMessageHandler(wsClosing, 1, 1);
    onmessageClosing({
      data: JSON.stringify({
        type: 'ack',
        requestId: 'req-closing-1',
        payload: { id: 'msg-closing' },
      }),
    });

    assert.equal(ackHandledRequests.length, 0, 'CLOSING socket must reject frames');
    assert.equal(dispatchedEvents.length, 0, 'CLOSING socket must not dispatch');

    const wsClosed = { readyState: 3 }; // WebSocket.CLOSED
    wsRef.current = wsClosed;
    const onmessageClosed = createMessageHandler(wsClosed, 1, 1);
    onmessageClosed({
      data: JSON.stringify({
        type: 'typing',
        payload: { userId: 'user-bob' },
      }),
    });

    assert.equal(dispatchedEvents.length, 0, 'CLOSED socket must not dispatch');
  });

  test('Test 4: Detached socket (wsRef.current !== ws) rejects incoming frames', () => {
    const oldWs = { readyState: 1 };
    const newWs = { readyState: 1 };
    wsRef.current = newWs; // Active socket replaced with new instance
    activeConnectionGenRef.current = 1;

    const oldOnmessage = createMessageHandler(oldWs, 1, 1);

    oldOnmessage({
      data: JSON.stringify({
        type: 'receive_message',
        payload: { id: 'msg-detached', content: 'From detached socket' },
      }),
    });

    assert.equal(dispatchedEvents.length, 0, 'Detached socket must be rejected by wsRef.current !== ws check');
  });

  test('Test 5: Stale generation rejects frames when active generation belongs to another connection', () => {
    const oldWs = { readyState: 1 };
    wsRef.current = oldWs;
    activeConnectionGenRef.current = 2; // Active connection advanced to Gen 2

    const oldOnmessage = createMessageHandler(oldWs, 1, 1); // Stale Gen 1 socket

    oldOnmessage({
      data: JSON.stringify({
        type: 'ack',
        requestId: 'req-stale-gen',
        payload: { id: 'msg-stale' },
      }),
    });

    assert.equal(ackHandledRequests.length, 0, 'Stale generation ACK must not be processed');
    assert.equal(dispatchedEvents.length, 0, 'Stale generation event must not be dispatched');
  });

  test('Test 6: Session isolation rejects frames from an obsolete account session', () => {
    const ws = { readyState: 1 };
    wsRef.current = ws;
    activeConnectionGenRef.current = 1;
    sessionGenRef.current = 2; // User switched accounts (sessionGen advanced to 2)

    const onmessage = createMessageHandler(ws, 1, 1); // Captures old sessionGen 1

    onmessage({
      data: JSON.stringify({
        type: 'receive_message',
        payload: { id: 'msg-other-user', content: 'Secret message for Alice' },
      }),
    });

    assert.equal(dispatchedEvents.length, 0, 'Frame from obsolete session must be rejected');
  });
});
