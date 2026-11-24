import React, { useRef, useEffect, useLayoutEffect, useCallback } from 'react';
import { useParams, Link } from 'react-router-dom';
import {
  ChevronLeft,
  MoreVertical,
  Paperclip,
  Send,
  Lock,
  MessageSquare,
  Loader2,
  AlertCircle,
  ArrowUp,
} from 'lucide-react';
import Avatar from '../components/Avatar';
import Button from '../components/Button';
import MessageItem from '../components/chat/MessageItem';
import MessageComposer from '../components/chat/MessageComposer';
import { useAuth } from '../hooks/useAuth';
import { useDirectChats } from '../hooks/useDirectChats';
import { useDirectMessages } from '../hooks/useDirectMessages';

export default function ChatPage({ type = 'dm' }) {
  const { userId, groupId } = useParams();
  const { user } = useAuth();
  const currentUserId = user?.id;

  const { getDirectChat, updateContactActivity } = useDirectChats();
  const isGroup = type === 'group' || Boolean(groupId);

  const contact = !isGroup && userId ? getDirectChat(userId) : null;

  // Resolve display name: for DMs, resolve from local index or fallback to User (short-id); for groups, format id
  const displayName = isGroup
    ? (groupId || 'group')
        .replace(/^group-/, '')
        .replace(/[-_]/g, ' ')
        .replace(/\b\w/g, (char) => char.toUpperCase())
    : contact?.name || (userId ? `User (${userId.slice(0, 8)})` : 'Direct message');

  // Direct messaging hook (inactive for groups per FE-007 boundary)
  const {
    messages,
    isLoading,
    isLoadingEarlier,
    hasMore,
    error,
    loadEarlierError,
    loadEarlierMessages,
    sendMessage,
    retryMessage,
    discardMessage,
    isConnected,
  } = useDirectMessages(isGroup ? null : userId);

  // Scroll Anchoring refs
  const scrollContainerRef = useRef(null);
  const isPrependingRef = useRef(false);
  const prevScrollHeightRef = useRef(0);
  const prevScrollTopRef = useRef(0);
  const isInitialScrollDoneRef = useRef(false);

  // Reset initial scroll flag when switching conversations
  useEffect(() => {
    isInitialScrollDoneRef.current = false;
  }, [userId]);

  // Scroll anchoring on prepend
  useLayoutEffect(() => {
    if (isPrependingRef.current && scrollContainerRef.current) {
      const newScrollHeight = scrollContainerRef.current.scrollHeight;
      const heightDelta = newScrollHeight - prevScrollHeightRef.current;
      scrollContainerRef.current.scrollTop = prevScrollTopRef.current + heightDelta;
      isPrependingRef.current = false;
    }
  }, [messages]);

  // Auto-scroll to bottom on initial load and subsequent incoming/outgoing messages
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container || isPrependingRef.current) return;

    if (!isInitialScrollDoneRef.current && messages.length > 0 && !isLoading) {
      container.scrollTop = container.scrollHeight;
      isInitialScrollDoneRef.current = true;
      return;
    }

    if (messages.length > 0 && isInitialScrollDoneRef.current) {
      const isNearBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 120;
      const lastMsg = messages[messages.length - 1];
      const isOwnMsg = lastMsg?.senderId === currentUserId;

      if (isNearBottom || isOwnMsg) {
        container.scrollTop = container.scrollHeight;
      }
    }
  }, [messages, isLoading, currentUserId]);

  // Wrap loadEarlierMessages to capture scroll snapshot
  const handleLoadEarlier = useCallback(async () => {
    if (scrollContainerRef.current) {
      prevScrollHeightRef.current = scrollContainerRef.current.scrollHeight;
      prevScrollTopRef.current = scrollContainerRef.current.scrollTop;
      isPrependingRef.current = true;
    }
    await loadEarlierMessages();
  }, [loadEarlierMessages]);

  // Send message and update sidebar activity upon successful ACK
  const handleSend = useCallback(
    async (content) => {
      const result = await sendMessage(content);
      if (result?.ok && result?.content) {
        // Outbound messages update sidebar activity strictly after server ACK
        updateContactActivity(userId, {
          messageId: result.messageId,
          name: contact?.name,
          lastMessage: result.content,
          lastMessageAt: result.createdAt || new Date().toISOString(),
        });
      }
      return result;
    },
    [sendMessage, updateContactActivity, userId, contact?.name]
  );

  // Retry message and update sidebar activity upon successful ACK
  const handleRetry = useCallback(
    async (messageId) => {
      const result = await retryMessage(messageId);
      if (result?.ok && result?.content) {
        // Retried messages update sidebar activity strictly after server ACK
        updateContactActivity(userId, {
          messageId: result.messageId,
          name: contact?.name,
          lastMessage: result.content,
          lastMessageAt: result.createdAt || new Date().toISOString(),
        });
      }
      return result;
    },
    [retryMessage, updateContactActivity, userId, contact?.name]
  );

  // Discard message from local queue and state
  const handleDiscard = useCallback(
    (messageId) => {
      discardMessage(messageId);
    },
    [discardMessage]
  );

  return (
    <div className="h-full flex flex-col bg-relay-bg select-none overflow-hidden">
      {/* Conversation Header */}
      <header className="h-16 px-4 bg-relay-surface border-b border-relay-border flex items-center justify-between shrink-0">
        <div className="flex items-center gap-3 min-w-0">
          {/* Mobile Back Button */}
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

      {/* Message Stream Area */}
      <div
        ref={scrollContainerRef}
        className="flex-1 overflow-y-auto p-4 flex flex-col min-h-0"
      >
        {isGroup ? (
          /* Presentation-Only Placeholder for Group Chat (FE-007 boundary) */
          <div className="flex-1 flex flex-col justify-end">
            <div className="max-w-md mx-auto text-center space-y-3 pb-8">
              <div className="w-10 h-10 rounded-full bg-relay-elevated border border-relay-border mx-auto flex items-center justify-center text-relay-accent">
                <MessageSquare className="w-5 h-5" />
              </div>
              <h3 className="text-sm font-medium text-relay-text-primary">
                Welcome to {displayName}
              </h3>
              <p className="text-xs text-relay-text-secondary leading-relaxed">
                Group messaging and group history synchronization will be implemented in subsequent tasks.
              </p>
              <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded bg-relay-elevated border border-relay-border-subtle text-[11px] text-relay-text-muted font-mono">
                <Lock className="w-3 h-3 text-relay-accent" />
                <span>End-to-end authenticated Relay transport</span>
              </div>
            </div>
          </div>
        ) : isLoading ? (
          /* Initial Loading State */
          <div className="flex-1 flex items-center justify-center">
            <div className="flex items-center gap-2 text-xs text-relay-text-muted">
              <Loader2 className="w-4 h-4 animate-spin text-relay-accent" />
              <span>Loading conversation history...</span>
            </div>
          </div>
        ) : error ? (
          /* Initial Load Error State */
          <div className="flex-1 flex items-center justify-center p-6">
            <div className="max-w-sm text-center space-y-2">
              <AlertCircle className="w-6 h-6 text-relay-status-error mx-auto" />
              <p className="text-sm text-relay-text-primary font-medium">Unable to load messages</p>
              <p className="text-xs text-relay-text-secondary">{error}</p>
            </div>
          </div>
        ) : (
          /* Active Direct Message Stream */
          <div className="flex flex-col justify-end min-h-full">
            {/* Backward Pagination Button */}
            {hasMore && (
              <div className="flex flex-col items-center py-2 mb-2">
                <button
                  type="button"
                  onClick={handleLoadEarlier}
                  disabled={isLoadingEarlier}
                  className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-medium bg-relay-elevated hover:bg-relay-elevated/80 border border-relay-border text-relay-text-secondary hover:text-relay-text-primary transition-colors disabled:opacity-50"
                >
                  {isLoadingEarlier ? (
                    <>
                      <Loader2 className="w-3 h-3 animate-spin text-relay-accent" />
                      <span>Loading earlier messages...</span>
                    </>
                  ) : (
                    <>
                      <ArrowUp className="w-3 h-3" />
                      <span>Load earlier messages</span>
                    </>
                  )}
                </button>
                {loadEarlierError && (
                  <span className="text-[11px] text-relay-status-error mt-1">{loadEarlierError}</span>
                )}
              </div>
            )}

            {/* Conversation Introduction if reached the very beginning */}
            {!hasMore && (
              <div className="text-center py-6 space-y-1 mb-4 border-b border-relay-border-subtle/40">
                <p className="text-xs font-medium text-relay-text-primary">
                  Conversation with {displayName}
                </p>
                <p className="text-[11px] text-relay-text-muted">
                  This is the start of your message history with {displayName}.
                </p>
              </div>
            )}

            {/* Message List */}
            {messages.length > 0 ? (
              <div className="space-y-1">
                {messages.map((message) => (
                  <MessageItem
                    key={message.id}
                    message={message}
                    isOwn={message.senderId === currentUserId}
                    onRetry={handleRetry}
                    onDiscard={handleDiscard}
                  />
                ))}
              </div>
            ) : (
              <div className="text-center py-12 space-y-2">
                <p className="text-xs text-relay-text-muted">No messages yet.</p>
                <p className="text-[11px] text-relay-text-secondary">Send a message below to begin.</p>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Message Composer */}
      {isGroup ? (
        /* Disabled Composer for Group Chat (FE-007 boundary) */
        <footer className="p-4 bg-relay-surface border-t border-relay-border shrink-0">
          <div className="max-w-4xl mx-auto flex items-end gap-2 bg-relay-elevated border border-relay-border rounded-lg p-2 opacity-50">
            <button type="button" disabled className="p-2 text-relay-text-muted">
              <Paperclip className="w-4 h-4" />
            </button>
            <textarea
              rows={1}
              disabled
              placeholder="Group messaging will be enabled in group tasks"
              className="flex-1 bg-transparent border-0 text-sm text-relay-text-primary placeholder:text-relay-text-muted py-1.5 px-1 resize-none"
            />
            <Button size="sm" disabled className="shrink-0">
              <Send className="w-3.5 h-3.5" />
            </Button>
          </div>
        </footer>
      ) : (
        /* Interactive Composer for Direct Messaging */
        <MessageComposer
          onSend={handleSend}
          disabled={isLoading}
          isConnected={isConnected}
        />
      )}
    </div>
  );
}
