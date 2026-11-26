import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { WebSocketContext } from '../src/context/WebSocketContext.jsx';
import ConnectionBanner from '../src/components/ConnectionBanner.jsx';

describe('FE-008 ConnectionBanner Lifecycle & Accessibility', () => {
  function renderWithContext(contextValue) {
    const defaultContext = {
      connectionStatus: 'disconnected',
      isConnected: false,
      hasConnected: false,
      reconnectAttempt: 0,
      maxReconnectAttempts: 10,
      reconnect: () => {},
      ...contextValue,
    };

    return renderToString(
      React.createElement(
        WebSocketContext.Provider,
        { value: defaultContext },
        React.createElement(ConnectionBanner, null)
      )
    );
  }

  test('Test 1: Initial page load (hasConnected === false) leaves banner hidden', () => {
    // Before initial connection has ever succeeded, banner must remain hidden
    const connectingHtml = renderWithContext({
      hasConnected: false,
      isConnected: false,
      connectionStatus: 'connecting',
      reconnectAttempt: 0,
    });
    assert.equal(connectingHtml, '', 'Banner should render nothing during initial connection');

    const disconnectedHtml = renderWithContext({
      hasConnected: false,
      isConnected: false,
      connectionStatus: 'disconnected',
      reconnectAttempt: 0,
    });
    assert.equal(disconnectedHtml, '', 'Banner should render nothing on initial load before any connection');
  });

  test('Test 2: Steady-state connected (isConnected === true) leaves banner hidden', () => {
    const html = renderWithContext({
      hasConnected: true,
      isConnected: true,
      connectionStatus: 'connected',
      reconnectAttempt: 0,
    });
    assert.equal(html, '', 'Banner should render nothing when connected');
  });

  test('Test 3: Active reconnecting displays attempt counter and warning style', () => {
    const html = renderWithContext({
      hasConnected: true,
      isConnected: false,
      connectionStatus: 'disconnected',
      reconnectAttempt: 2,
      maxReconnectAttempts: 10,
    });

    assert.ok(html.includes('role="status"'), 'Should have role="status" for accessibility');
    assert.ok(html.includes('aria-live="polite"'), 'Should have aria-live="polite"');
    assert.ok(
      html.includes('Connection lost. Reconnecting to Relay (attempt 2 of 10)...'),
      'Should display current reconnect attempt count'
    );
    assert.ok(html.includes('Reconnect now'), 'Should display "Reconnect now" action button');
    assert.ok(html.includes('bg-relay-status-warning'), 'Should use warning styling');
    assert.ok(!html.includes('bg-relay-status-error'), 'Should not use error styling while reconnecting');
  });

  test('Test 4: In-flight 10th attempt shows attempt progress, not exhausted state', () => {
    // When connectionStatus is 'connecting' on the 10th attempt, it is actively trying
    const html = renderWithContext({
      hasConnected: true,
      isConnected: false,
      connectionStatus: 'connecting',
      reconnectAttempt: 10,
      maxReconnectAttempts: 10,
    });

    assert.ok(
      html.includes('Connection lost. Reconnecting to Relay (attempt 10 of 10)...'),
      'Should show attempt 10 of 10 in progress'
    );
    assert.ok(html.includes('Reconnect now'), 'Should display "Reconnect now" button during in-flight attempt');
    assert.ok(!html.includes('Maximum reconnect attempts reached'), 'Must not report exhausted while connecting');
  });

  test('Test 5: Exhausted state after 10 failed attempts displays failure and manual Reconnect', () => {
    // When connectionStatus is 'disconnected' and reconnectAttempt >= 10, attempts are exhausted
    const html = renderWithContext({
      hasConnected: true,
      isConnected: false,
      connectionStatus: 'disconnected',
      reconnectAttempt: 10,
      maxReconnectAttempts: 10,
    });

    assert.ok(
      html.includes('Connection lost. Maximum reconnect attempts reached.'),
      'Should display maximum attempts reached message'
    );
    assert.ok(html.includes('Reconnect</span>'), 'Should display manual "Reconnect" button text');
    assert.ok(!html.includes('Reconnect now'), 'Should not display "Reconnect now" in exhausted state');
    assert.ok(html.includes('bg-relay-status-error'), 'Should use error styling when exhausted');
  });

  test('Test 6: Exhausted state when reconnectAttempt exceeds maxReconnectAttempts', () => {
    const html = renderWithContext({
      hasConnected: true,
      isConnected: false,
      connectionStatus: 'disconnected',
      reconnectAttempt: 12,
      maxReconnectAttempts: 10,
    });

    assert.ok(
      html.includes('Connection lost. Maximum reconnect attempts reached.'),
      'Should handle reconnectAttempt > max gracefully'
    );
    assert.ok(html.includes('bg-relay-status-error'), 'Should use error styling');
  });
});
