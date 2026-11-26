import { useContext } from 'react';
import { PresenceContext } from '../context/PresenceContext';

/**
 * Hook to access real-time presence information.
 *
 * @returns {{
 *   isUserOnline: (userId: string) => boolean,
 *   onlineUserIds: Set<string>,
 *   onlineCount: number,
 * }}
 */
export function usePresence() {
  const context = useContext(PresenceContext);
  if (!context) {
    throw new Error('usePresence must be used within a PresenceProvider');
  }
  return context;
}

export default usePresence;
