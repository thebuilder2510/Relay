import React, { useState, useMemo } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Search, Plus, MessageSquare, Activity, LogOut, AlertCircle, RefreshCw, Users } from 'lucide-react';
import { useAuth } from '../hooks/useAuth';
import { useDirectChats } from '../hooks/useDirectChats';
import { useGroupChats } from '../hooks/useGroupChats';
import { usePresence } from '../hooks/usePresence';
import { useTyping } from '../hooks/useTyping';
import { compareConversations } from '../context/DirectChatContext';
import { compareGroups } from '../context/GroupChatContext';
import { normalizeIsoTimestamp } from '../hooks/useDirectMessages';
import Input from '../components/Input';
import Avatar from '../components/Avatar';
import ConversationItem from './ConversationItem';
import UserSearchModal from '../components/UserSearchModal';
import CreateGroupModal from '../components/CreateGroupModal';

export default function Sidebar({ className = '' }) {
  const navigate = useNavigate();
  const { user, logout, forceLocalLogout } = useAuth();
  const {
    directChats,
    isLoading,
    isLoadingMore,
    error,
    hasMore,
    loadMoreConversations,
    refreshConversations,
  } = useDirectChats();

  const {
    groups,
    isLoading: isGroupsLoading,
    error: groupsError,
    refreshGroups,
    getMemberName,
  } = useGroupChats();

  const { isUserOnline } = usePresence();
  const { isDirectUserTyping, getGroupTypingUserIds } = useTyping();

  const [filter, setFilter] = useState('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [isSearchModalOpen, setIsSearchModalOpen] = useState(false);
  const [isCreateGroupModalOpen, setIsCreateGroupModalOpen] = useState(false);
  const [isLoggingOut, setIsLoggingOut] = useState(false);
  const [logoutError, setLogoutError] = useState(null);
  const [showNetworkPrompt, setShowNetworkPrompt] = useState(false);

  // Formats activity timestamp for conversation item preview
  const formatTimestamp = (isoString) => {
    if (!isoString) return '';
    try {
      const date = new Date(isoString);
      if (isNaN(date.getTime())) return '';
      const now = new Date();
      const isToday =
        date.getDate() === now.getDate() &&
        date.getMonth() === now.getMonth() &&
        date.getFullYear() === now.getFullYear();

      if (isToday) {
        return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      }

      const yesterday = new Date(now);
      yesterday.setDate(yesterday.getDate() - 1);
      const isYesterday =
        date.getDate() === yesterday.getDate() &&
        date.getMonth() === yesterday.getMonth() &&
        date.getFullYear() === yesterday.getFullYear();

      if (isYesterday) {
        return 'Yesterday';
      }

      return date.toLocaleDateString([], { month: 'short', day: 'numeric' });
    } catch {
      return '';
    }
  };

  const sortedDirectChats = useMemo(() => {
    return [...directChats].sort(compareConversations).map((c) => ({
      key: `dm-${c.userId}`,
      userId: c.userId,
      to: `/dm/${c.userId}`,
      name: c.name,
      snippet: c.lastMessage || (c.isTemporary ? 'Draft' : 'Direct message'),
      timestamp: formatTimestamp(c.lastMessageAt || c.addedAt),
      activityTime: c.lastMessageAt || c.addedAt || '',
      isGroup: false,
    }));
  }, [directChats]);

  const sortedGroupChats = useMemo(() => {
    return [...groups].sort(compareGroups).map((g) => ({
      key: `group-${g.id}`,
      id: g.id,
      to: `/group/${g.id}`,
      name: g.name,
      snippet: g.lastMessage || 'Group conversation',
      timestamp: formatTimestamp(g.lastMessageAt),
      activityTime: g.lastMessageAt || '',
      isGroup: true,
      role: g.role,
    }));
  }, [groups]);

  const allConversations = useMemo(() => {
    if (filter === 'dm') return sortedDirectChats;
    if (filter === 'group') return sortedGroupChats;

    return [...sortedDirectChats, ...sortedGroupChats].sort((a, b) => {
      const normA = normalizeIsoTimestamp(a.activityTime);
      const normB = normalizeIsoTimestamp(b.activityTime);
      const timeDiff = normB.localeCompare(normA);
      if (timeDiff !== 0) return timeDiff;
      return a.name.localeCompare(b.name);
    });
  }, [filter, sortedDirectChats, sortedGroupChats]);

  const filteredConversations = useMemo(() => {
    if (!searchQuery.trim()) return allConversations;
    const query = searchQuery.trim().toLowerCase();
    return allConversations.filter((item) => item.name.toLowerCase().includes(query));
  }, [allConversations, searchQuery]);

  const handleLogout = async () => {
    if (isLoggingOut) return; // Prevent duplicate submissions

    setIsLoggingOut(true);
    setLogoutError(null);
    setShowNetworkPrompt(false);

    try {
      await logout();
      navigate('/login', { replace: true });
    } catch (err) {
      if (err.code === 'RATE_LIMITED') {
        setLogoutError('Sign out rate limit reached. Please wait a few minutes before trying again.');
      } else if (err.code === 'NETWORK_ERROR' || err.code === 'TIMEOUT') {
        setShowNetworkPrompt(true);
        setLogoutError('Connection lost while signing out. The server session may still be active.');
      } else {
        setLogoutError(err.message || 'Server error while signing out. Your session remains active.');
      }
    } finally {
      setIsLoggingOut(false);
    }
  };

  const handleForceLocalLogout = () => {
    forceLocalLogout();
    navigate('/login', { replace: true });
  };

  return (
    <aside
      className={`h-full flex flex-col bg-relay-surface border-r border-relay-border select-none ${className}`}
    >
      {/* Sidebar Header */}
      <div className="p-4 border-b border-relay-border flex items-center justify-between shrink-0">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-lg bg-relay-accent flex items-center justify-center text-white shadow-sm">
            <MessageSquare className="w-4 h-4" />
          </div>
          <div>
            <h1 className="text-base font-bold tracking-tight text-relay-text-primary leading-tight">
              Relay
            </h1>
            <p className="text-[11px] text-relay-text-secondary">Messages</p>
          </div>
        </div>

        <div className="flex items-center gap-1">
          <Link
            to="/diagnostic"
            title="FE-001 Diagnostics"
            className="p-1.5 rounded-md text-relay-text-secondary hover:text-relay-text-primary hover:bg-relay-elevated transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-relay-accent"
          >
            <Activity className="w-4 h-4" />
          </Link>
          <button
            type="button"
            title="Create new group"
            onClick={() => setIsCreateGroupModalOpen(true)}
            className="p-1.5 rounded-md text-relay-text-secondary hover:text-relay-text-primary hover:bg-relay-elevated transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-relay-accent"
          >
            <Users className="w-4 h-4" />
          </button>
          <button
            type="button"
            title="New direct message"
            onClick={() => setIsSearchModalOpen(true)}
            className="p-1.5 rounded-md text-relay-text-secondary hover:text-relay-text-primary hover:bg-relay-elevated transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-relay-accent"
          >
            <Plus className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Search Input */}
      <div className="p-3 border-b border-relay-border-subtle shrink-0">
        <Input
          leadingIcon={Search}
          placeholder="Search conversations..."
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          size="sm"
        />
      </div>

      {/* Filter Tabs */}
      <div className="px-3 pt-2 pb-1 flex items-center gap-1 border-b border-relay-border-subtle shrink-0">
        {[
          { key: 'all', label: 'All' },
          { key: 'dm', label: 'Direct' },
          { key: 'group', label: 'Groups' },
        ].map((tab) => (
          <button
            key={tab.key}
            type="button"
            onClick={() => setFilter(tab.key)}
            className={`px-3 py-1 rounded-md text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-relay-accent ${
              filter === tab.key
                ? 'bg-relay-elevated text-relay-text-primary border border-relay-border'
                : 'text-relay-text-secondary hover:text-relay-text-primary hover:bg-relay-elevated/40'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* Conversation List */}
      <div className="flex-1 overflow-y-auto min-h-0">
        {isLoading && directChats.length === 0 ? (
          /* Loading Skeletons */
          <div className="p-3 space-y-3">
            {[1, 2, 3].map((idx) => (
              <div key={idx} className="flex items-center gap-3 animate-pulse">
                <div className="w-10 h-10 rounded-full bg-relay-elevated shrink-0" />
                <div className="flex-1 space-y-2 py-1 min-w-0">
                  <div className="h-3 bg-relay-elevated rounded w-1/3" />
                  <div className="h-2.5 bg-relay-elevated/60 rounded w-2/3" />
                </div>
              </div>
            ))}
          </div>
        ) : error && directChats.length === 0 ? (
          /* Error State with Retry */
          <div className="p-6 text-center space-y-3">
            <div className="w-10 h-10 rounded-full bg-relay-status-error/10 border border-relay-status-error/30 mx-auto flex items-center justify-center text-relay-status-error">
              <AlertCircle className="w-5 h-5" />
            </div>
            <div className="space-y-1">
              <p className="text-xs font-medium text-relay-text-primary">Failed to load conversations</p>
              <p className="text-[11px] text-relay-text-secondary leading-relaxed">
                {error.message || 'Unable to connect to the Relay server.'}
              </p>
            </div>
            <button
              type="button"
              onClick={refreshConversations}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium bg-relay-elevated hover:bg-[#30363D] text-relay-text-primary transition-colors border border-relay-border"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>Retry</span>
            </button>
          </div>
        ) : filteredConversations.length > 0 ? (
          <div>
            {filteredConversations.map((item) => {
              const isOnline = !item.isGroup && isUserOnline(item.userId);
              let displaySnippet = item.snippet;

              if (!item.isGroup && isDirectUserTyping(item.userId)) {
                displaySnippet = <span className="text-relay-accent italic font-medium">typing...</span>;
              } else if (item.isGroup) {
                const typingUserIds = getGroupTypingUserIds(item.id);
                if (typingUserIds.length === 1) {
                  const name = getMemberName(item.id, typingUserIds[0]) || `Member (${typingUserIds[0].slice(0, 8)})`;
                  displaySnippet = <span className="text-relay-accent italic font-medium">{name} is typing...</span>;
                } else if (typingUserIds.length > 1) {
                  displaySnippet = <span className="text-relay-accent italic font-medium">{typingUserIds.length} people are typing...</span>;
                }
              }

              return (
                <ConversationItem
                  key={item.key}
                  to={item.to}
                  name={item.name}
                  snippet={displaySnippet}
                  timestamp={item.timestamp}
                  isOnline={isOnline}
                  isGroup={item.isGroup}
                />
              );
            })}

            {/* Pagination Controls */}
            {hasMore && filter !== 'group' && (
              <div className="p-3 text-center border-t border-relay-border-subtle">
                <button
                  type="button"
                  disabled={isLoadingMore}
                  onClick={loadMoreConversations}
                  className="w-full py-1.5 px-3 rounded text-xs font-medium text-relay-text-secondary hover:text-relay-text-primary hover:bg-relay-elevated transition-colors disabled:opacity-50 inline-flex items-center justify-center gap-1.5"
                >
                  {isLoadingMore ? (
                    <>
                      <span className="w-3.5 h-3.5 border-2 border-relay-text-secondary border-t-transparent rounded-full animate-spin inline-block" />
                      <span>Loading earlier...</span>
                    </>
                  ) : (
                    <span>Load earlier conversations</span>
                  )}
                </button>
              </div>
            )}
          </div>
        ) : filter === 'group' ? (
          <div className="p-6 text-center text-xs text-relay-text-muted">
            No group conversations yet.
          </div>
        ) : directChats.length === 0 ? (
          <div className="p-6 text-center space-y-3">
            <div className="w-10 h-10 rounded-full bg-relay-elevated border border-relay-border mx-auto flex items-center justify-center text-relay-text-muted">
              <MessageSquare className="w-5 h-5" />
            </div>
            <div className="space-y-1">
              <p className="text-xs font-medium text-relay-text-primary">No conversations yet</p>
              <p className="text-[11px] text-relay-text-secondary leading-relaxed max-w-[200px] mx-auto">
                Search the user directory to start a direct message.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setIsSearchModalOpen(true)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium bg-relay-accent hover:bg-relay-accent-hover text-white transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-relay-accent shadow-sm"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>New message</span>
            </button>
          </div>
        ) : (
          <div className="p-6 text-center text-xs text-relay-text-muted">
            No conversations match your filter.
          </div>
        )}
      </div>

      {/* Logout Error / Network Failure Prompt */}
      {logoutError && (
        <div className="p-3 border-t border-relay-status-error/30 bg-relay-status-error/10 text-xs text-relay-status-error shrink-0 space-y-2">
          <div className="flex items-start gap-2">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
            <p className="leading-tight">{logoutError}</p>
          </div>
          {showNetworkPrompt && (
            <div className="flex items-center gap-2 pt-1">
              <button
                type="button"
                onClick={handleLogout}
                disabled={isLoggingOut}
                className="px-2 py-1 rounded bg-relay-elevated hover:bg-[#30363D] text-[11px] font-medium text-relay-text-primary transition-colors inline-flex items-center gap-1 border border-relay-border"
              >
                <RefreshCw className="w-3 h-3" />
                Retry Sign Out
              </button>
              <button
                type="button"
                onClick={handleForceLocalLogout}
                className="px-2 py-1 rounded bg-relay-status-error/20 hover:bg-relay-status-error/30 text-[11px] font-medium text-relay-status-error transition-colors border border-relay-status-error/40"
              >
                Force Local Sign Out
              </button>
            </div>
          )}
        </div>
      )}

      {/* Sidebar Footer: Authenticated User Info & Sign Out */}
      <div className="p-3 border-t border-relay-border bg-relay-surface flex items-center justify-between shrink-0">
        {user ? (
          <div className="flex items-center gap-2.5 min-w-0 flex-1 mr-2">
            <Avatar name={user.name} size="sm" />
            <div className="min-w-0 flex-1">
              <p className="text-xs font-medium text-relay-text-primary truncate leading-tight">
                {user.name}
              </p>
              <p className="font-mono text-[10px] text-relay-text-secondary truncate">
                {user.number}
              </p>
            </div>
          </div>
        ) : (
          <div className="flex items-center gap-1.5 text-[11px] text-relay-text-muted">
            <span className="font-mono">Precision Slate UI</span>
          </div>
        )}

        {user && (
          <button
            type="button"
            title="Sign Out"
            onClick={handleLogout}
            disabled={isLoggingOut}
            className="p-1.5 rounded-md text-relay-text-secondary hover:text-relay-status-error hover:bg-relay-status-error/10 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-relay-status-error disabled:opacity-50 shrink-0"
          >
            {isLoggingOut ? (
              <span className="w-4 h-4 border-2 border-relay-text-secondary border-t-transparent rounded-full animate-spin inline-block" />
            ) : (
              <LogOut className="w-4 h-4" />
            )}
          </button>
        )}
      </div>

      {/* User Search Dialog */}
      <UserSearchModal
        isOpen={isSearchModalOpen}
        onClose={() => setIsSearchModalOpen(false)}
      />

      {/* Create Group Dialog */}
      <CreateGroupModal
        isOpen={isCreateGroupModalOpen}
        onClose={() => setIsCreateGroupModalOpen(false)}
      />
    </aside>
  );
}
