import React from 'react';
import { NavLink } from 'react-router-dom';
import Avatar from '../components/Avatar';

export default function ConversationItem({
  to,
  name,
  snippet,
  timestamp,
  unreadCount = 0,
  isOnline = false,
  isGroup = false,
}) {
  return (
    <NavLink
      to={to}
      className={({ isActive }) =>
        `flex items-center gap-3 pr-3 py-2.5 transition-colors duration-150 border-b border-relay-border-subtle/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-relay-accent ${
          isActive
            ? 'bg-relay-elevated border-l-2 border-l-relay-accent pl-[14px]'
            : 'hover:bg-relay-elevated/50 border-l-2 border-l-transparent pl-4'
        }`
      }
    >
      <Avatar
        name={name}
        isGroup={isGroup}
        isOnline={isOnline}
        size="md"
      />

      <div className="flex-1 min-w-0">
        <div className="flex items-center justify-between gap-1 mb-0.5">
          <span className="text-sm font-medium text-relay-text-primary truncate">
            {name}
          </span>
          {timestamp && (
            <span className="text-[11px] font-mono text-relay-text-muted shrink-0">
              {timestamp}
            </span>
          )}
        </div>
        <div className="flex items-center justify-between gap-2">
          <p className="text-xs text-relay-text-secondary truncate">
            {snippet || 'No messages yet'}
          </p>
          {unreadCount > 0 && (
            <span className="inline-flex items-center justify-center min-w-4 h-4 px-1 text-[10px] font-mono font-medium rounded-full bg-relay-accent text-white shrink-0">
              {unreadCount}
            </span>
          )}
        </div>
      </div>
    </NavLink>
  );
}
