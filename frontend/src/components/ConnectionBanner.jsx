import React from 'react';
import { AlertTriangle, RefreshCw, WifiOff } from 'lucide-react';
import { useWebSocket } from '../hooks/useWebSocket';

/**
 * ConnectionBanner Component
 *
 * Renders an accessible status banner during WebSocket disconnection.
 * State Rules:
 * - Hidden on initial page load (hasConnected === false)
 * - Hidden when successfully connected (isConnected === true)
 * - Active reconnecting: shows progress (attempt X of Y)
 * - Exhausted: shows failure and manual "Reconnect" button
 */
export default function ConnectionBanner({ className = '' }) {
  const {
    connectionStatus,
    isConnected,
    hasConnected,
    reconnectAttempt,
    maxReconnectAttempts = 10,
    reconnect,
  } = useWebSocket();

  // Hidden on initial connection or when steady-state connected
  if (!hasConnected || isConnected) {
    return null;
  }

  const isExhausted = connectionStatus === 'disconnected' && reconnectAttempt >= maxReconnectAttempts;

  return (
    <div
      role="status"
      aria-live="polite"
      className={`w-full px-4 py-2 flex items-center justify-between text-xs font-medium z-40 transition-colors select-none ${
        isExhausted
          ? 'bg-relay-status-error/15 border-b border-relay-status-error/30 text-relay-status-error'
          : 'bg-relay-status-warning/15 border-b border-relay-status-warning/30 text-relay-status-warning'
      } ${className}`}
    >
      <div className="flex items-center gap-2 min-w-0">
        {isExhausted ? (
          <WifiOff className="w-4 h-4 shrink-0 text-relay-status-error" />
        ) : (
          <span className="relative flex h-2 w-2 shrink-0">
            <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-relay-status-warning opacity-75" />
            <span className="relative inline-flex rounded-full h-2 w-2 bg-relay-status-warning" />
          </span>
        )}
        <span className="truncate">
          {isExhausted
            ? 'Connection lost. Maximum reconnect attempts reached.'
            : `Connection lost. Reconnecting to Relay (attempt ${reconnectAttempt || 1} of ${maxReconnectAttempts})...`}
        </span>
      </div>

      <div className="flex items-center gap-2 shrink-0 ml-3">
        <button
          type="button"
          onClick={reconnect}
          className={`inline-flex items-center gap-1 px-2.5 py-1 rounded text-[11px] font-semibold border transition-colors focus-visible:outline-none focus-visible:ring-1 ${
            isExhausted
              ? 'bg-relay-status-error/20 hover:bg-relay-status-error/30 border-relay-status-error/40 text-relay-text-primary focus-visible:ring-relay-status-error'
              : 'bg-relay-status-warning/20 hover:bg-relay-status-warning/30 border-relay-status-warning/40 text-relay-text-primary focus-visible:ring-relay-status-warning'
          }`}
        >
          <RefreshCw className="w-3 h-3" />
          <span>{isExhausted ? 'Reconnect' : 'Reconnect now'}</span>
        </button>
      </div>
    </div>
  );
}
