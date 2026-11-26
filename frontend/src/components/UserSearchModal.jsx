import React, { useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { Search, X, Users, AlertCircle, RefreshCw, ChevronRight } from 'lucide-react';
import { useUserSearch } from '../hooks/useUserSearch';
import { useDirectChats } from '../hooks/useDirectChats';
import { usePresence } from '../hooks/usePresence';
import Avatar from './Avatar';
import Button from './Button';

/**
 * UserSearchModal
 *
 * Precision Slate dialog for discovering users in the Relay directory.
 * - Initial state: idle prompt (no automatic API requests).
 * - Queries GET /api/v1/users on 300ms debounced non-empty input.
 * - Keyset pagination, stale response cancellation, and deduplication.
 * - Selecting a contact adds them to the local DM index and navigates to /dm/:userId.
 */
export default function UserSearchModal({ isOpen, onClose }) {
  const navigate = useNavigate();
  const { addDirectChat } = useDirectChats();
  const { isUserOnline } = usePresence();
  const inputRef = useRef(null);

  const {
    query,
    setQuery,
    users,
    isLoading,
    isLoadingMore,
    error,
    hasMore,
    loadMore,
    retry,
    clearSearch,
  } = useUserSearch();

  // Focus search input when modal opens; reset search on close
  useEffect(() => {
    let focusTimer = null;
    if (isOpen) {
      focusTimer = setTimeout(() => inputRef.current?.focus(), 50);
    } else {
      clearSearch();
    }

    return () => {
      if (focusTimer) {
        clearTimeout(focusTimer);
      }
    };
  }, [isOpen, clearSearch]);

  // Handle Escape key to dismiss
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

  const handleSelectUser = (user) => {
    addDirectChat({ userId: user.id, name: user.name });
    onClose();
    navigate(`/dm/${user.id}`);
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm select-none"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-lg bg-relay-surface border border-relay-border rounded-xl shadow-2xl flex flex-col max-h-[85vh] overflow-hidden animate-in fade-in zoom-in-95 duration-150">
        {/* Modal Header */}
        <div className="p-4 border-b border-relay-border flex items-center justify-between shrink-0">
          <div>
            <h2 id="modal-title" className="text-base font-semibold text-relay-text-primary tracking-tight">
              New direct message
            </h2>
            <p className="text-xs text-relay-text-secondary mt-0.5">
              Find colleagues and contacts by name
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close dialog"
            className="p-1.5 rounded-md text-relay-text-secondary hover:text-relay-text-primary hover:bg-relay-elevated transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-relay-accent"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Search Bar */}
        <div className="p-3 border-b border-relay-border-subtle bg-relay-surface shrink-0">
          <div className="relative flex items-center">
            <Search className="w-4 h-4 text-relay-text-muted absolute left-3 pointer-events-none" />
            <input
              ref={inputRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search by first name or start of name..."
              className="w-full bg-relay-elevated border border-relay-border rounded-md pl-9 pr-9 py-2 text-sm text-relay-text-primary placeholder:text-relay-text-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-relay-accent transition-colors"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery('')}
                aria-label="Clear search query"
                className="absolute right-2.5 p-1 rounded text-relay-text-muted hover:text-relay-text-primary transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-relay-accent"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>

        {/* Results Container */}
        <div className="flex-1 overflow-y-auto min-h-[220px] p-2">
          {/* Initial Idle State */}
          {!query.trim() && !isLoading && (
            <div className="flex flex-col items-center justify-center h-full text-center py-12 px-4">
              <div className="w-12 h-12 rounded-xl bg-relay-elevated border border-relay-border flex items-center justify-center text-relay-accent mb-3">
                <Users className="w-6 h-6" />
              </div>
              <p className="text-sm font-medium text-relay-text-primary mb-1">
                Find someone to message
              </p>
              <p className="text-xs text-relay-text-secondary max-w-xs">
                Search for someone by name.
              </p>
            </div>
          )}

          {/* Loading Spinner */}
          {isLoading && (
            <div className="flex flex-col items-center justify-center py-14 space-y-3">
              <span className="w-6 h-6 border-2 border-relay-accent border-t-transparent rounded-full animate-spin" />
              <p className="text-xs text-relay-text-secondary">Searching user directory...</p>
            </div>
          )}

          {/* Error Banner */}
          {error && !isLoading && (
            <div className="p-4 m-2 rounded-lg bg-relay-status-error/10 border border-relay-status-error/30 text-xs text-relay-status-error space-y-2">
              <div className="flex items-start gap-2">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <p className="leading-tight font-medium">Failed to search directory.</p>
              </div>
              <p className="text-[11px] text-relay-text-secondary">{error.message || 'Please check your connection.'}</p>
              <Button onClick={retry} variant="secondary" size="sm" className="mt-1">
                <RefreshCw className="w-3 h-3 mr-1" /> Retry
              </Button>
            </div>
          )}

          {/* Empty Results */}
          {!isLoading && !error && query.trim() && users.length === 0 && (
            <div className="flex flex-col items-center justify-center py-14 text-center px-4">
              <p className="text-sm font-medium text-relay-text-primary mb-1">
                No users found
              </p>
              <p className="text-xs text-relay-text-secondary max-w-xs">
                No matching contacts found for "{query}". Check spelling or search by the start of their name.
              </p>
            </div>
          )}

          {/* User Results List */}
          {!isLoading && users.length > 0 && (
            <div className="space-y-1" role="listbox">
              {users.map((user) => (
                <button
                  key={user.id}
                  type="button"
                  role="option"
                  aria-selected="false"
                  onClick={() => handleSelectUser(user)}
                  className="w-full flex items-center justify-between p-2.5 rounded-lg hover:bg-relay-elevated border border-transparent hover:border-relay-border-subtle transition-colors text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-relay-accent group"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <Avatar name={user.name} size="md" isOnline={isUserOnline(user.id)} />
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-relay-text-primary truncate group-hover:text-relay-accent transition-colors">
                        {user.name}
                      </p>
                      <p className="text-xs text-relay-text-secondary truncate">
                        Start direct message
                      </p>
                    </div>
                  </div>
                  <ChevronRight className="w-4 h-4 text-relay-text-muted group-hover:text-relay-text-primary transition-colors shrink-0 ml-2" />
                </button>
              ))}

              {/* Load More Pagination Button */}
              {hasMore && (
                <div className="pt-2 pb-1 text-center">
                  <Button
                    onClick={loadMore}
                    isLoading={isLoadingMore}
                    variant="secondary"
                    size="sm"
                    className="w-full text-xs"
                  >
                    Load more contacts
                  </Button>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Modal Footer */}
        <div className="p-3 border-t border-relay-border bg-relay-surface/80 flex items-center justify-between text-[11px] text-relay-text-muted shrink-0">
          <span>Relay User Directory</span>
          <span>Press ESC to dismiss</span>
        </div>
      </div>
    </div>
  );
}
