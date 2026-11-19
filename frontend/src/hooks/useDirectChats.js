import { useContext } from 'react';
import { DirectChatContext } from '../context/DirectChatContext';

/**
 * Custom hook to consume the DirectChatContext.
 * Throws a descriptive error if called outside DirectChatProvider.
 */
export function useDirectChats() {
  const context = useContext(DirectChatContext);
  if (!context) {
    throw new Error('useDirectChats must be used within a DirectChatProvider');
  }
  return context;
}

export default useDirectChats;
