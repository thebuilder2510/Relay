import React from 'react';
import { useParams, Link } from 'react-router-dom';
import {
  ChevronLeft,
  MoreVertical,
  Paperclip,
  Send,
  Lock,
  MessageSquare,
} from 'lucide-react';
import Avatar from '../components/Avatar';
import Button from '../components/Button';
import { useDirectChats } from '../hooks/useDirectChats';

export default function ChatPage({ type = 'dm' }) {
  const { userId, groupId } = useParams();
  const { getDirectChat } = useDirectChats();
  const isGroup = type === 'group' || Boolean(groupId);

  const contact = !isGroup && userId ? getDirectChat(userId) : null;

  // Resolve display name: for DMs, resolve from local index or fallback to User (short-id); for groups, format id
  const displayName = isGroup
    ? (groupId || 'group')
        .replace(/^group-/, '')
        .replace(/[-_]/g, ' ')
        .replace(/\b\w/g, (char) => char.toUpperCase())
    : contact?.name || (userId ? `User (${userId.slice(0, 8)})` : 'Direct message');

  return (
    <div className="h-full flex flex-col bg-relay-bg select-none overflow-hidden">
      {/* Conversation Header */}
      <header className="h-16 px-4 bg-relay-surface border-b border-relay-border flex items-center justify-between shrink-0">
        <div className="flex items-center gap-3 min-w-0">
          {/* Mobile Back Button (Visible on mobile screens only) */}
          <Link
            to="/"
            className="md:hidden p-1.5 -ml-1 rounded-md text-relay-text-secondary hover:text-relay-text-primary hover:bg-relay-elevated transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-relay-accent"
            title="Back to conversations"
          >
            <ChevronLeft className="w-5 h-5" />
          </Link>

          <Avatar
            name={displayName}
            isGroup={isGroup}
            isOnline={false}
            size="md"
          />

          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-relay-text-primary truncate">
              {displayName}
            </h2>
            <div className="flex items-center gap-2 text-xs">
              {isGroup ? (
                <span className="text-relay-text-muted">Group conversation</span>
              ) : (
                <span className="text-relay-text-muted">Direct message</span>
              )}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            title="Conversation options (presentation only)"
            className="p-2 rounded-md text-relay-text-secondary hover:text-relay-text-primary hover:bg-relay-elevated transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-relay-accent"
          >
            <MoreVertical className="w-4 h-4" />
          </button>
        </div>
      </header>

      {/* Message Stream Area (Presentation / Empty State) */}
      <div className="flex-1 overflow-y-auto p-4 flex flex-col justify-end min-h-0">
        <div className="max-w-md mx-auto text-center space-y-3 pb-8">
          <div className="w-10 h-10 rounded-full bg-relay-elevated border border-relay-border mx-auto flex items-center justify-center text-relay-accent">
            <MessageSquare className="w-5 h-5" />
          </div>
          <h3 className="text-sm font-medium text-relay-text-primary">
            {isGroup ? `Welcome to ${displayName}` : `Conversation with ${displayName}`}
          </h3>
          <p className="text-xs text-relay-text-secondary leading-relaxed">
            This is the start of this {isGroup ? 'group chat' : 'direct conversation'}. Messaging,
            history, and WebSocket synchronization will be wired in subsequent tasks.
          </p>
          <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded bg-relay-elevated border border-relay-border-subtle text-[11px] text-relay-text-muted font-mono">
            <Lock className="w-3 h-3 text-relay-accent" />
            <span>End-to-end authenticated Relay transport</span>
          </div>
        </div>
      </div>

      {/* Message Composer (Presentation-Only Placeholder) */}
      <footer className="p-4 bg-relay-surface border-t border-relay-border shrink-0">
        <div className="max-w-4xl mx-auto flex items-end gap-2 bg-relay-elevated border border-relay-border rounded-lg p-2 focus-within:border-relay-accent focus-within:ring-1 focus-within:ring-relay-accent transition-colors">
          <button
            type="button"
            title="Attach file (presentation only)"
            disabled
            className="p-2 rounded-md text-relay-text-muted hover:text-relay-text-secondary disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
          >
            <Paperclip className="w-4 h-4" />
          </button>

          <textarea
            rows={1}
            disabled
            placeholder="Type a message... (composer will be enabled in messaging task)"
            className="flex-1 bg-transparent border-0 resize-none text-sm text-relay-text-primary placeholder:text-relay-text-muted focus:outline-none disabled:opacity-60 disabled:cursor-not-allowed py-1.5 px-1 max-h-32"
          />

          <Button
            size="sm"
            disabled
            title="Send message (disabled in layout phase)"
            className="shrink-0"
          >
            <Send className="w-3.5 h-3.5" />
          </Button>
        </div>
        <p className="text-[11px] text-center text-relay-text-muted mt-2">
          FE-002 Application Layout &bull; Composer controls are non-interactive presentation placeholders
        </p>
      </footer>
    </div>
  );
}
