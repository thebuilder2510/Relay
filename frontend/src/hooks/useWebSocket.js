import { useContext } from 'react';
import { WebSocketContext } from '../context/WebSocketContext';

/**
 * Hook to access the WebSocket context for messaging transport.
 *
 * @returns {{
 *   connectionStatus: 'connecting' | 'connected' | 'disconnected',
 *   isConnected: boolean,
 *   isQueuePaused: boolean,
 *   sendDirectMessage: (params: { id: string, to: string, content: string, onStatusChange?: Function }) => Promise<any>,
 *   sendGroupMessage: (params: { id: string, groupId: string, content: string, onStatusChange?: Function }) => Promise<any>,
 *   sendReadReceipts: (params: { to: string, messageIds: string[] }) => string|null,
 *   getPendingHead: () => Object|null,
 *   subscribe: (eventType: string, callback: (payload: any, requestId?: string) => void) => () => void,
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
