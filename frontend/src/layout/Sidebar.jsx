import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { Search, Plus, MessageSquare, Activity } from 'lucide-react';
import Input from '../components/Input';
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
  const [filter, setFilter] = useState('all');
  const [searchQuery, setSearchQuery] = useState('');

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

      {/* Sidebar Footer */}
      <div className="p-3 border-t border-relay-border bg-relay-surface flex items-center justify-between shrink-0 text-xs text-relay-text-muted">
        <span className="font-mono text-[11px]">Precision Slate UI</span>
        <span className="flex items-center gap-1.5 text-[11px] text-relay-status-online">
          <span className="w-1.5 h-1.5 rounded-full bg-relay-status-online" />
          Ready
        </span>
      </div>
    </aside>
  );
}
