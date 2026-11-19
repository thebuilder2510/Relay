import { useContext } from 'react';
import { WebSocketContext } from '../context/WebSocketContext';

/**
 * Hook to access the WebSocket context for direct messaging transport.
 *
 * @returns {{
 *   connectionStatus: 'connecting' | 'connected' | 'disconnected',
 *   isConnected: boolean,
 *   sendDirectMessage: ({ id: string, to: string, content: string, requestId?: string }) => Promise<any>,
 *   subscribe: (eventType: string, callback: (payload: any, requestId?: string) => void) => () => void,
 *   reconnect: () => void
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
