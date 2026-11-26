import { useContext } from 'react';
import { TypingContext } from '../context/TypingContext';

/**
 * Hook to access typing state and outbound typing controls.
 *
 * @returns {{
 *   isDirectUserTyping: (userId: string) => boolean,
 *   getGroupTypingUserIds: (groupId: string) => string[],
 *   notifyTyping: (params: { isGroup: boolean, targetId: string }) => void,
 *   notifyStopTyping: (params?: { isGroup?: boolean, targetId?: string }) => void,
 * }}
 */
export function useTyping() {
  const context = useContext(TypingContext);
  if (!context) {
    throw new Error('useTyping must be used within a TypingProvider');
  }
  return context;
}

export default useTyping;
