import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  X,
  Users,
  Shield,
  UserCheck,
  UserX,
  Plus,
  Loader2,
  AlertCircle,
  LogOut,
  Trash2,
  ArrowUpRight,
  ArrowDownRight,
} from 'lucide-react';
import { useAuth } from '../hooks/useAuth';
import { useGroupChats } from '../hooks/useGroupChats';
import { useUserSearch } from '../hooks/useUserSearch';
import { usePresence } from '../hooks/usePresence';
import Avatar from './Avatar';
import Button from './Button';
import Input from './Input';

/**
 * GroupMembersModal
 *
 * Precision Slate dialog for inspecting group members, adding members,
 * managing administrative roles, leaving, and deleting the group.
 */
export default function GroupMembersModal({ isOpen, onClose, groupId }) {
  const navigate = useNavigate();
  const { user } = useAuth();
  const currentUserId = user?.id;
  const { isUserOnline } = usePresence();

  const {
    getGroup,
    getGroupDetails,
    addMember,
    removeMember,
    updateMemberRole,
    deleteGroup,
  } = useGroupChats();

  const [groupData, setGroupData] = useState(null);
  const [isLoadingDetails, setIsLoadingDetails] = useState(false);
  const [actionError, setActionError] = useState(null);
  const [isAddingMode, setIsAddingMode] = useState(false);
  const [pendingActionUserId, setPendingActionUserId] = useState(null);

  const {
    query,
    setQuery,
    users,
    isLoading: isSearching,
    error: searchError,
    clearSearch,
  } = useUserSearch();

  const loadDetails = useCallback(async () => {
    if (!groupId) return;
    setIsLoadingDetails(true);
    setActionError(null);
    try {
      const data = await getGroupDetails(groupId, true);
      setGroupData(data);
    } catch (err) {
      setActionError(err.message || 'Failed to load group details');
    } finally {
      setIsLoadingDetails(false);
    }
  }, [groupId, getGroupDetails]);

  useEffect(() => {
    if (isOpen && groupId) {
      setIsAddingMode(false);
      setActionError(null);
      clearSearch();
      loadDetails();
    }
  }, [isOpen, groupId, loadDetails, clearSearch]);

  useEffect(() => {
    function handleKeyDown(e) {
      if (e.key === 'Escape' && isOpen) {
        onClose();
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  const members = groupData?.members || [];
  const currentUserMembership = members.find((m) => m.userId === currentUserId);
  const isCallerAdmin = currentUserMembership?.role === 'ADMIN';

  const adminCount = useMemo(() => {
    return members.filter((m) => m.role === 'ADMIN').length;
  }, [members]);

  if (!isOpen) return null;

  // Add member
  const handleAddMember = async (targetUser) => {
    if (!groupId || !targetUser?.id) return;
    setPendingActionUserId(targetUser.id);
    setActionError(null);
    try {
      await addMember({ groupId, userId: targetUser.id });
      await loadDetails();
      clearSearch();
      setIsAddingMode(false);
    } catch (err) {
      setActionError(err.message || 'Failed to add member to group');
    } finally {
      setPendingActionUserId(null);
    }
  };

  // Remove member
  const handleRemoveMember = async (targetUserId) => {
    if (!groupId || !targetUserId) return;
    setPendingActionUserId(targetUserId);
    setActionError(null);
    try {
      await removeMember({ groupId, userId: targetUserId });
      await loadDetails();
    } catch (err) {
      setActionError(err.message || 'Failed to remove member');
    } finally {
      setPendingActionUserId(null);
    }
  };

  // Toggle role (promote to ADMIN / demote to MEMBER)
  const handleToggleRole = async (targetMember) => {
    if (!groupId || !targetMember?.userId) return;
    const isTargetAdmin = targetMember.role === 'ADMIN';

    // Guard: last admin cannot be demoted
    if (isTargetAdmin && adminCount <= 1) {
      setActionError('Cannot demote the sole group admin. Promote another member first.');
      return;
    }

    const nextRole = isTargetAdmin ? 'MEMBER' : 'ADMIN';
    setPendingActionUserId(targetMember.userId);
    setActionError(null);

    try {
      await updateMemberRole({ groupId, userId: targetMember.userId, role: nextRole });
      await loadDetails();
    } catch (err) {
      setActionError(err.message || 'Failed to update member role');
    } finally {
      setPendingActionUserId(null);
    }
  };

  // Leave group
  const handleLeaveGroup = async () => {
    if (!groupId || !currentUserId) return;

    if (isCallerAdmin && adminCount <= 1 && members.length > 1) {
      setActionError('You cannot leave as the sole admin. Please promote another member first or delete the group.');
      return;
    }

    if (!window.confirm('Are you sure you want to leave this group?')) {
      return;
    }

    setActionError(null);
    try {
      await removeMember({ groupId, userId: currentUserId });
      onClose();
      navigate('/');
    } catch (err) {
      setActionError(err.message || 'Failed to leave group');
    }
  };

  // Delete group
  const handleDeleteGroup = async () => {
    if (!groupId) return;

    if (!window.confirm('Are you sure you want to delete this group permanently? All messages and membership will be removed.')) {
      return;
    }

    setActionError(null);
    try {
      await deleteGroup(groupId);
      onClose();
      navigate('/');
    } catch (err) {
      setActionError(err.message || 'Failed to delete group');
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="group-members-title"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm select-none"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-lg bg-relay-surface border border-relay-border rounded-xl shadow-2xl flex flex-col max-h-[85vh] overflow-hidden animate-in fade-in zoom-in-95 duration-150">
        {/* Header */}
        <div className="p-4 border-b border-relay-border flex items-center justify-between shrink-0">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-relay-accent flex items-center justify-center text-white">
              <Users className="w-4 h-4" />
            </div>
            <div>
              <h2 id="group-members-title" className="text-base font-semibold text-relay-text-primary tracking-tight">
                {groupData?.name || 'Group Details'}
              </h2>
              <p className="text-xs text-relay-text-secondary">
                {members.length} {members.length === 1 ? 'member' : 'members'} •{' '}
                {isCallerAdmin ? 'You are an Admin' : 'Member'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close dialog"
            className="p-1.5 rounded-md text-relay-text-secondary hover:text-relay-text-primary hover:bg-relay-elevated transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Action Error Banner */}
        {actionError && (
          <div className="p-3 mx-4 mt-3 rounded-md bg-relay-status-error/10 border border-relay-status-error/30 text-xs text-relay-status-error flex items-center gap-2 shrink-0">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{actionError}</span>
          </div>
        )}

        {/* Member Action Bar */}
        {isCallerAdmin && (
          <div className="px-4 py-2.5 border-b border-relay-border-subtle bg-relay-surface flex items-center justify-between shrink-0">
            <span className="text-xs font-medium text-relay-text-secondary">
              Admin Controls
            </span>
            <Button
              type="button"
              variant={isAddingMode ? 'secondary' : 'ghost'}
              size="sm"
              onClick={() => {
                setIsAddingMode((prev) => !prev);
                clearSearch();
              }}
            >
              <Plus className="w-3.5 h-3.5 mr-1" />
              <span>{isAddingMode ? 'Done Adding' : 'Add Member'}</span>
            </Button>
          </div>
        )}

        {/* Add Member Search Panel */}
        {isAddingMode && isCallerAdmin && (
          <div className="p-4 border-b border-relay-border-subtle bg-relay-bg/60 space-y-3 shrink-0">
            <Input
              placeholder="Search users to add to group..."
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              size="sm"
            />

            {isSearching ? (
              <div className="p-3 text-center text-xs text-relay-text-muted flex items-center justify-center gap-2">
                <Loader2 className="w-3.5 h-3.5 animate-spin text-relay-accent" />
                <span>Searching...</span>
              </div>
            ) : searchError ? (
              <div className="p-2 text-center text-xs text-relay-status-error">
                {searchError.message || 'Failed to search users'}
              </div>
            ) : query.trim() && users.length === 0 ? (
              <div className="p-3 text-center text-xs text-relay-text-muted">
                No users found
              </div>
            ) : users.length > 0 ? (
              <div className="max-h-36 overflow-y-auto space-y-1">
                {users.map((targetUser) => {
                  const isAlreadyMember = members.some((m) => m.userId === targetUser.id);
                  const isPending = pendingActionUserId === targetUser.id;

                  return (
                    <div
                      key={targetUser.id}
                      className="flex items-center justify-between p-2 rounded-md bg-relay-surface border border-relay-border text-xs"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <Avatar name={targetUser.name} size="sm" isOnline={isUserOnline(targetUser.id)} />
                        <span className="font-medium text-relay-text-primary truncate">
                          {targetUser.name}
                        </span>
                      </div>
                      <div>
                        {isAlreadyMember ? (
                          <span className="text-[11px] text-relay-text-muted">Already member</span>
                        ) : (
                          <Button
                            size="sm"
                            variant="primary"
                            disabled={isPending}
                            onClick={() => handleAddMember(targetUser)}
                          >
                            {isPending ? (
                              <Loader2 className="w-3 h-3 animate-spin" />
                            ) : (
                              <span>Add</span>
                            )}
                          </Button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : null}
          </div>
        )}

        {/* Members List */}
        <div className="flex-1 overflow-y-auto p-4 space-y-2 min-h-48">
          {isLoadingDetails && members.length === 0 ? (
            <div className="p-8 text-center text-xs text-relay-text-muted flex items-center justify-center gap-2">
              <Loader2 className="w-4 h-4 animate-spin text-relay-accent" />
              <span>Loading members...</span>
            </div>
          ) : members.length === 0 ? (
            <div className="p-8 text-center text-xs text-relay-text-muted">
              No members found
            </div>
          ) : (
            members.map((member) => {
              const isSelf = member.userId === currentUserId;
              const isTargetAdmin = member.role === 'ADMIN';
              const isPending = pendingActionUserId === member.userId;

              return (
                <div
                  key={member.userId}
                  className="flex items-center justify-between p-2.5 rounded-lg bg-relay-elevated/40 border border-relay-border hover:bg-relay-elevated transition-colors"
                >
                  {/* Member Identity */}
                  <div className="flex items-center gap-3 min-w-0">
                    <Avatar name={member.name} size="sm" isOnline={isUserOnline(member.userId)} />
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="text-xs font-semibold text-relay-text-primary truncate">
                          {member.name}
                        </span>
                        {isSelf && (
                          <span className="text-[10px] text-relay-text-muted font-mono">(you)</span>
                        )}
                      </div>
                      <div className="flex items-center gap-1 mt-0.5">
                        {isTargetAdmin ? (
                          <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-mono font-medium bg-amber-500/15 text-amber-400 border border-amber-500/30">
                            <Shield className="w-2.5 h-2.5" />
                            <span>Admin</span>
                          </span>
                        ) : (
                          <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-mono text-relay-text-muted bg-relay-elevated">
                            Member
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Admin Actions */}
                  {isCallerAdmin && (
                    <div className="flex items-center gap-1 shrink-0">
                      {/* Promote / Demote */}
                      <button
                        type="button"
                        disabled={isPending || (isTargetAdmin && adminCount <= 1)}
                        onClick={() => handleToggleRole(member)}
                        title={
                          isTargetAdmin
                            ? adminCount <= 1
                              ? 'Cannot demote the only admin'
                              : 'Demote to Member'
                            : 'Promote to Admin'
                        }
                        className={`p-1.5 rounded-md text-xs transition-colors ${
                          isTargetAdmin
                            ? adminCount <= 1
                              ? 'text-relay-text-muted opacity-40 cursor-not-allowed'
                              : 'text-amber-400 hover:bg-amber-500/15'
                            : 'text-relay-text-secondary hover:text-relay-text-primary hover:bg-relay-elevated'
                        }`}
                      >
                        {isTargetAdmin ? (
                          <ArrowDownRight className="w-3.5 h-3.5" />
                        ) : (
                          <ArrowUpRight className="w-3.5 h-3.5" />
                        )}
                      </button>

                      {/* Remove Member (cannot remove self via this button) */}
                      {!isSelf && (
                        <button
                          type="button"
                          disabled={isPending}
                          onClick={() => handleRemoveMember(member.userId)}
                          title="Remove from group"
                          className="p-1.5 rounded-md text-relay-text-muted hover:text-relay-status-error hover:bg-relay-status-error/10 transition-colors"
                        >
                          <UserX className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>

        {/* Footer Actions */}
        <div className="p-4 border-t border-relay-border bg-relay-surface flex items-center justify-between shrink-0">
          <div className="flex items-center gap-2">
            {/* Leave Group Button */}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={handleLeaveGroup}
              className="text-relay-status-error hover:bg-relay-status-error/10 hover:text-relay-status-error"
            >
              <LogOut className="w-3.5 h-3.5 mr-1" />
              <span>Leave Group</span>
            </Button>

            {/* Delete Group Button (Admin only) */}
            {isCallerAdmin && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={handleDeleteGroup}
                className="text-relay-status-error hover:bg-relay-status-error/10 hover:text-relay-status-error"
              >
                <Trash2 className="w-3.5 h-3.5 mr-1" />
                <span>Delete</span>
              </Button>
            )}
          </div>

          <Button type="button" variant="secondary" size="sm" onClick={onClose}>
            Close
          </Button>
        </div>
      </div>
    </div>
  );
}
