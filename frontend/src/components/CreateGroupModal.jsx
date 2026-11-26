import React, { useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { X, Users, Loader2, AlertCircle, Plus, Check } from 'lucide-react';
import { useGroupChats } from '../hooks/useGroupChats';
import { useUserSearch } from '../hooks/useUserSearch';
import Avatar from './Avatar';
import Button from './Button';
import Input from './Input';

/**
 * Modal dialog for creating a new group conversation.
 * Allows entering a group name and selecting initial group members.
 */
export default function CreateGroupModal({ isOpen, onClose }) {
  const navigate = useNavigate();
  const { createGroup } = useGroupChats();
  const [name, setName] = useState('');
  const [selectedUsers, setSelectedUsers] = useState([]);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [formError, setFormError] = useState(null);

  const nameInputRef = useRef(null);

  const {
    query,
    setQuery,
    users,
    isLoading: isSearching,
    error: searchError,
    clearSearch,
  } = useUserSearch();

  useEffect(() => {
    if (isOpen) {
      setName('');
      setSelectedUsers([]);
      setFormError(null);
      clearSearch();
      setTimeout(() => nameInputRef.current?.focus(), 50);
    }
  }, [isOpen, clearSearch]);

  useEffect(() => {
    function handleKeyDown(e) {
      if (e.key === 'Escape' && isOpen) {
        onClose();
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const handleToggleUser = (user) => {
    setSelectedUsers((prev) => {
      const exists = prev.some((u) => u.id === user.id);
      if (exists) {
        return prev.filter((u) => u.id !== user.id);
      } else {
        if (prev.length >= 100) {
          setFormError('A group cannot have more than 100 initial members');
          return prev;
        }
        return [...prev, user];
      }
    });
  };

  const handleCreate = async (e) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      setFormError('Group name is required');
      return;
    }
    if (trimmed.length > 100) {
      setFormError('Group name cannot exceed 100 characters');
      return;
    }

    setIsSubmitting(true);
    setFormError(null);

    try {
      const memberIds = selectedUsers.map((u) => u.id);
      const newGroup = await createGroup({ name: trimmed, memberIds });
      onClose();
      if (newGroup?.id) {
        navigate(`/group/${newGroup.id}`);
      }
    } catch (err) {
      setFormError(err.message || 'Failed to create group');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="create-group-title"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm select-none"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-lg bg-relay-surface border border-relay-border rounded-xl shadow-2xl flex flex-col max-h-[90vh] overflow-hidden animate-in fade-in zoom-in-95 duration-150">
        {/* Header */}
        <div className="p-4 border-b border-relay-border flex items-center justify-between shrink-0">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-relay-accent flex items-center justify-center text-white">
              <Users className="w-4 h-4" />
            </div>
            <div>
              <h2 id="create-group-title" className="text-base font-semibold text-relay-text-primary tracking-tight">
                Create new group
              </h2>
              <p className="text-xs text-relay-text-secondary">
                Collaborate with multiple team members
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

        {/* Form Body */}
        <form onSubmit={handleCreate} className="flex-1 flex flex-col overflow-hidden">
          <div className="p-4 space-y-4 border-b border-relay-border-subtle shrink-0">
            {formError && (
              <div className="p-2.5 rounded-md bg-relay-status-error/10 border border-relay-status-error/30 text-xs text-relay-status-error flex items-center gap-2">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{formError}</span>
              </div>
            )}

            <div>
              <label htmlFor="group-name" className="block text-xs font-medium text-relay-text-secondary mb-1">
                Group Name *
              </label>
              <input
                ref={nameInputRef}
                id="group-name"
                type="text"
                maxLength={100}
                placeholder="e.g. Engineering Team"
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="w-full px-3 py-2 bg-relay-bg border border-relay-border rounded-md text-sm text-relay-text-primary placeholder:text-relay-text-muted focus:outline-none focus:ring-2 focus:ring-relay-accent"
              />
            </div>

            {/* Selected Member Chips */}
            {selectedUsers.length > 0 && (
              <div>
                <label className="block text-xs font-medium text-relay-text-secondary mb-1.5">
                  Selected Members ({selectedUsers.length})
                </label>
                <div className="flex flex-wrap gap-1.5 max-h-24 overflow-y-auto p-1 bg-relay-bg/50 border border-relay-border-subtle rounded-md">
                  {selectedUsers.map((user) => (
                    <span
                      key={user.id}
                      className="inline-flex items-center gap-1.5 px-2 py-1 rounded bg-relay-elevated border border-relay-border text-xs text-relay-text-primary"
                    >
                      <span>{user.name}</span>
                      <button
                        type="button"
                        onClick={() => handleToggleUser(user)}
                        className="text-relay-text-muted hover:text-relay-text-primary"
                        aria-label={`Remove ${user.name}`}
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </span>
                  ))}
                </div>
              </div>
            )}

            {/* User Search Input */}
            <div>
              <label className="block text-xs font-medium text-relay-text-secondary mb-1">
                Add Members (optional)
              </label>
              <Input
                placeholder="Search users by name to add..."
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                size="sm"
              />
            </div>
          </div>

          {/* Search Results List */}
          <div className="flex-1 overflow-y-auto p-2 min-h-36">
            {isSearching ? (
              <div className="flex items-center justify-center p-6 text-xs text-relay-text-muted gap-2">
                <Loader2 className="w-4 h-4 animate-spin text-relay-accent" />
                <span>Searching directory...</span>
              </div>
            ) : searchError ? (
              <div className="p-4 text-center text-xs text-relay-status-error">
                {searchError.message || 'Failed to search users'}
              </div>
            ) : query.trim() && users.length === 0 ? (
              <div className="p-6 text-center text-xs text-relay-text-muted">
                No users found matching "{query}"
              </div>
            ) : !query.trim() && selectedUsers.length === 0 ? (
              <div className="p-6 text-center text-xs text-relay-text-muted">
                Type above to search and select group members
              </div>
            ) : (
              <div className="space-y-1">
                {users.map((user) => {
                  const isSelected = selectedUsers.some((u) => u.id === user.id);
                  return (
                    <div
                      key={user.id}
                      onClick={() => handleToggleUser(user)}
                      className={`flex items-center justify-between p-2 rounded-md cursor-pointer transition-colors ${
                        isSelected
                          ? 'bg-relay-accent/15 border border-relay-accent/30'
                          : 'hover:bg-relay-elevated/70'
                      }`}
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <Avatar name={user.name} size="sm" />
                        <span className="text-xs font-medium text-relay-text-primary truncate">
                          {user.name}
                        </span>
                      </div>
                      <div className="shrink-0">
                        {isSelected ? (
                          <div className="w-5 h-5 rounded-full bg-relay-accent text-white flex items-center justify-center">
                            <Check className="w-3 h-3" />
                          </div>
                        ) : (
                          <div className="w-5 h-5 rounded-full border border-relay-border flex items-center justify-center text-relay-text-muted hover:text-relay-text-primary">
                            <Plus className="w-3 h-3" />
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Footer */}
          <div className="p-4 border-t border-relay-border bg-relay-surface flex items-center justify-end gap-2 shrink-0">
            <Button type="button" variant="ghost" size="sm" onClick={onClose} disabled={isSubmitting}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" size="sm" disabled={isSubmitting || !name.trim()}>
              {isSubmitting ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin mr-1.5" />
                  <span>Creating...</span>
                </>
              ) : (
                <span>Create Group</span>
              )}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}
