import React, { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Search, Plus, MessageSquare, Activity, LogOut, AlertCircle, RefreshCw } from 'lucide-react';
import { useAuth } from '../hooks/useAuth';
import Input from '../components/Input';
import Avatar from '../components/Avatar';
import ConversationItem from './ConversationItem';

/**
 * TEMPORARY MOCK DATA (FE-002 Layout Only)
 * Explicitly isolated placeholder data to verify sidebar scrolling, active route indicators,
 * filter tabs, unread badge styles, and responsive navigation.
 * NOTE: This data is not synchronized with the backend and will be replaced in FE-005/FE-006.
 */
const TEMPORARY_MOCK_CONVERSATIONS = [
  {
    id: 'user-alice',
    type: 'dm',
    to: '/dm/user-alice',
    name: 'Alice Smith',
    snippet: 'Checking if the new API deployment finished',
    timestamp: '14:20',
    unreadCount: 2,
    isOnline: true,
  },
  {
    id: 'group-engineering',
    type: 'group',
    to: '/group/group-engineering',
    name: 'Engineering Team',
    snippet: 'Dave: Docker Compose config has been updated',
    timestamp: '13:45',
    unreadCount: 0,
    isGroup: true,
  },
  {
    id: 'user-bob',
    type: 'dm',
    to: '/dm/user-bob',
    name: 'Bob Jones',
    snippet: 'Sounds good, let us review it tomorrow morning',
    timestamp: 'Yesterday',
    unreadCount: 0,
    isOnline: false,
  },
  {
    id: 'group-design',
    type: 'group',
    to: '/group/group-design',
    name: 'Product Design',
    snippet: 'Precision Slate palette tokens are finalized',
    timestamp: 'Nov 17',
    unreadCount: 1,
    isGroup: true,
  },
  {
    id: 'user-charlie',
    type: 'dm',
    to: '/dm/user-charlie',
    name: 'Charlie Davis',
    snippet: 'Thanks for the quick confirmation!',
    timestamp: 'Nov 16',
    unreadCount: 0,
    isOnline: true,
  },
];

export default function Sidebar({ className = '' }) {
  const navigate = useNavigate();
  const { user, logout, forceLocalLogout } = useAuth();

  const [filter, setFilter] = useState('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [isLoggingOut, setIsLoggingOut] = useState(false);
  const [logoutError, setLogoutError] = useState(null);
  const [showNetworkPrompt, setShowNetworkPrompt] = useState(false);

  const filteredConversations = TEMPORARY_MOCK_CONVERSATIONS.filter((item) => {
    const matchesFilter =
      filter === 'all' ||
      (filter === 'dm' && item.type === 'dm') ||
      (filter === 'group' && item.type === 'group');

    const matchesSearch =
      !searchQuery.trim() ||
      item.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
      item.snippet.toLowerCase().includes(searchQuery.toLowerCase());

    return matchesFilter && matchesSearch;
  });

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
            title="New conversation placeholder"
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
        {filteredConversations.length > 0 ? (
          <div>
            {filteredConversations.map((item) => (
              <ConversationItem
                key={item.id}
                to={item.to}
                name={item.name}
                snippet={item.snippet}
                timestamp={item.timestamp}
                unreadCount={item.unreadCount}
                isOnline={item.isOnline}
                isGroup={item.isGroup}
              />
            ))}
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
    </aside>
  );
}
