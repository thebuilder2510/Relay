import { useContext } from 'react';
import { GroupChatContext } from '../context/GroupChatContext';

/**
 * Hook to access the GroupChatContext for group conversation metadata and mutations.
 *
 * @returns {{
 *   groups: Array<{ id: string, name: string, role: 'ADMIN' | 'MEMBER', lastMessage: string|null, lastMessageAt: string|null, isGroup: boolean }>,
 *   isLoading: boolean,
 *   error: any,
 *   refreshGroups: () => Promise<void>,
 *   getGroup: (groupId: string) => Object|null,
 *   getGroupDetails: (groupId: string, forceRefresh?: boolean) => Promise<Object|null>,
 *   getMemberName: (groupId: string, userId: string) => string|null,
 *   createGroup: (data: { name: string, memberIds?: string[] }) => Promise<Object>,
 *   addMember: (data: { groupId: string, userId: string }) => Promise<Object>,
 *   removeMember: (data: { groupId: string, userId: string }) => Promise<void>,
 *   updateMemberRole: (data: { groupId: string, userId: string, role: 'ADMIN' | 'MEMBER' }) => Promise<Object>,
 *   deleteGroup: (groupId: string) => Promise<void>,
 * }}
 */
export function useGroupChats() {
  const context = useContext(GroupChatContext);
  if (!context) {
    throw new Error('useGroupChats must be used within a GroupChatProvider');
  }
  return context;
}

export default useGroupChats;
