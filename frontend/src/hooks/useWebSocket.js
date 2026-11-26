import { useContext } from 'react';
import { WebSocketContext } from '../context/WebSocketContext';

/**
 * Hook to access the WebSocket context for messaging transport.
 *
 * @returns {{
 *   connectionStatus: 'connecting' | 'connected' | 'disconnected',
 *   isConnected: boolean,
 *   isReconnecting: boolean,
 *   connectionGen: number|null,
 *   reconnectAttempt: number,
 *   maxReconnectAttempts: number,
 *   hasConnected: boolean,
 *   isQueuePaused: boolean,
 *   sendDirectMessage: (params: { id: string, to: string, content: string, onStatusChange?: Function }) => Promise<any>,
 *   sendGroupMessage: (params: { id: string, groupId: string, content: string, onStatusChange?: Function }) => Promise<any>,
 *   sendReadReceipts: (params: { to: string, messageIds: string[] }) => string|null,
 *   sendDirectTyping: (params: { to: string, isTyping: boolean }) => void,
 *   sendGroupTyping: (params: { groupId: string, isTyping: boolean }) => void,
 *   getPendingHead: () => Object|null,
 *   subscribe: (eventType: string, callback: (payload: any, requestId?: string, meta?: { sessionGen: number, connectionGen: number }) => void) => () => void,
 *   reconnect: () => void,
 *   reconcileSettledMessages: (confirmedMessages: Array<Object>) => number,
 *   retryHead: (messageId?: string) => boolean,
 *   discardHead: (messageId?: string) => boolean,
 * }}
 */
export function useWebSocket() {
  const context = useContext(WebSocketContext);
  if (!context) {
    throw new Error('useWebSocket must be used within a WebSocketProvider');
  }
  return context;
}

export default useWebSocket;
