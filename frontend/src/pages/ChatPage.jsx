import React, { useState, useRef, useEffect, useLayoutEffect, useCallback } from 'react';
import { useParams, Link } from 'react-router-dom';
import {
  ChevronLeft,
  Users,
  Loader2,
  AlertCircle,
  ArrowUp,
} from 'lucide-react';
import Avatar from '../components/Avatar';
import MessageItem from '../components/chat/MessageItem';
import MessageComposer from '../components/chat/MessageComposer';
import GroupMembersModal from '../components/GroupMembersModal';
import { useAuth } from '../hooks/useAuth';
import { useDirectChats } from '../hooks/useDirectChats';
import { useDirectMessages } from '../hooks/useDirectMessages';
import { useGroupChats } from '../hooks/useGroupChats';
import { useGroupMessages } from '../hooks/useGroupMessages';
import { usePresence } from '../hooks/usePresence';
import { useTyping } from '../hooks/useTyping';

export default function ChatPage({ type = 'dm' }) {
  const { userId, groupId } = useParams();
  const { user } = useAuth();
  const currentUserId = user?.id;

  const isGroup = type === 'group' || Boolean(groupId);

  const { getDirectChat, updateContactActivity } = useDirectChats();
  const { getGroup, getGroupDetails, getMemberName, updateGroupActivity } = useGroupChats();
  const { isUserOnline } = usePresence();
  const { isDirectUserTyping, getGroupTypingUserIds, notifyTyping, notifyStopTyping } = useTyping();

  const [isMembersModalOpen, setIsMembersModalOpen] = useState(false);

  // Clean up typing on conversation switch or unmount
  useEffect(() => {
    return () => {
      notifyStopTyping({ isGroup, targetId: isGroup ? groupId : userId });
    };
  }, [userId, groupId, isGroup, notifyStopTyping]);

  // Load group details in background to populate member name cache
  useEffect(() => {
    if (isGroup && groupId) {
      getGroupDetails(groupId).catch(() => {});
    }
  }, [isGroup, groupId, getGroupDetails]);

  const contact = !isGroup && userId ? getDirectChat(userId) : null;
  const group = isGroup && groupId ? getGroup(groupId) : null;

  // Resolve display name
  const displayName = isGroup
    ? group?.name || (groupId || 'group')
        .replace(/^group-/, '')
        .replace(/[-_]/g, ' ')
        .replace(/\b\w/g, (char) => char.toUpperCase())
    : contact?.name || (userId ? `User (${userId.slice(0, 8)})` : 'Direct message');

  // Unified messaging hook branching
  const dm = useDirectMessages(isGroup ? null : userId);
  const gm = useGroupMessages(isGroup ? groupId : null);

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
  } = isGroup ? gm : dm;

  // Real-time presence & typing calculations
  const isOnline = !isGroup && userId ? isUserOnline(userId) : false;
  const isDirectTyping = !isGroup && userId ? isDirectUserTyping(userId) : false;
  const groupTypingUserIds = isGroup && groupId ? getGroupTypingUserIds(groupId) : [];
  const isGroupTyping = groupTypingUserIds.length > 0;
  const isPeerTyping = isGroup ? isGroupTyping : isDirectTyping;

  let typingLabel = '';
  if (isDirectTyping) {
    typingLabel = `${displayName} is typing...`;
  } else if (isGroupTyping) {
    if (groupTypingUserIds.length === 1) {
      const name = getMemberName(groupId, groupTypingUserIds[0]) || `Member (${groupTypingUserIds[0].slice(0, 8)})`;
      typingLabel = `${name} is typing...`;
    } else if (groupTypingUserIds.length === 2) {
      const name1 = getMemberName(groupId, groupTypingUserIds[0]) || `Member (${groupTypingUserIds[0].slice(0, 8)})`;
      const name2 = getMemberName(groupId, groupTypingUserIds[1]) || `Member (${groupTypingUserIds[1].slice(0, 8)})`;
      typingLabel = `${name1} and ${name2} are typing...`;
    } else {
      const name1 = getMemberName(groupId, groupTypingUserIds[0]) || `Member (${groupTypingUserIds[0].slice(0, 8)})`;
      const name2 = getMemberName(groupId, groupTypingUserIds[1]) || `Member (${groupTypingUserIds[1].slice(0, 8)})`;
      typingLabel = `${name1}, ${name2}, and ${groupTypingUserIds.length - 2} others are typing...`;
    }
  }

  // Scroll Anchoring refs
  const scrollContainerRef = useRef(null);
  const isPrependingRef = useRef(false);
  const prevScrollHeightRef = useRef(0);
  const prevScrollTopRef = useRef(0);
  const isInitialScrollDoneRef = useRef(false);

  // Reset initial scroll flag when switching conversations
  useEffect(() => {
    isInitialScrollDoneRef.current = false;
  }, [userId, groupId]);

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
        if (!isGroup && userId) {
          // Direct messages update sidebar activity strictly after server ACK
          updateContactActivity(userId, {
            messageId: result.messageId,
            name: contact?.name,
            lastMessage: result.content,
            lastMessageAt: result.createdAt || new Date().toISOString(),
          });
        } else if (isGroup && groupId) {
          // Group messages update sidebar activity strictly after server ACK
          updateGroupActivity(groupId, {
            messageId: result.messageId,
            lastMessage: result.content,
            lastMessageAt: result.createdAt || new Date().toISOString(),
          });
        }
      }
      return result;
    },
    [sendMessage, updateContactActivity, updateGroupActivity, isGroup, userId, groupId, contact?.name]
  );

  // Retry message and update sidebar activity upon successful ACK
  const handleRetry = useCallback(
    async (messageId) => {
      const result = await retryMessage(messageId);
      if (result?.ok && result?.content) {
        if (!isGroup && userId) {
          updateContactActivity(userId, {
            messageId: result.messageId,
            name: contact?.name,
            lastMessage: result.content,
            lastMessageAt: result.createdAt || new Date().toISOString(),
          });
        } else if (isGroup && groupId) {
          updateGroupActivity(groupId, {
            messageId: result.messageId,
            lastMessage: result.content,
            lastMessageAt: result.createdAt || new Date().toISOString(),
          });
        }
      }
      return result;
    },
    [retryMessage, updateContactActivity, updateGroupActivity, isGroup, userId, groupId, contact?.name]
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
            isOnline={isOnline}
            size="md"
          />

          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-relay-text-primary truncate">
              {displayName}
            </h2>
            <div className="flex items-center gap-2 text-xs">
              {isGroup ? (
                isGroupTyping ? (
                  <span className="text-relay-accent font-medium animate-pulse truncate max-w-[220px]">
                    {typingLabel}
                  </span>
                ) : (
                  <span className="text-relay-text-muted">
                    {group?.role ? `${group.role.toLowerCase()} • Group conversation` : 'Group conversation'}
                  </span>
                )
              ) : isDirectTyping ? (
                <span className="text-relay-accent font-medium animate-pulse">typing...</span>
              ) : isOnline ? (
                <span className="text-relay-status-online flex items-center gap-1 font-medium">
                  <span className="w-1.5 h-1.5 rounded-full bg-relay-status-online inline-block" />
                  Online
                </span>
              ) : (
                <span className="text-relay-text-muted">Offline</span>
              )}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-1">
          {isGroup && (
            <button
              type="button"
              onClick={() => setIsMembersModalOpen(true)}
              title="Group members & options"
              className="p-2 rounded-md text-relay-text-secondary hover:text-relay-text-primary hover:bg-relay-elevated transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-relay-accent"
            >
              <Users className="w-4 h-4" />
            </button>
          )}
        </div>
      </header>

      {/* Message Stream Area */}
      <div
        ref={scrollContainerRef}
        className="flex-1 overflow-y-auto p-4 flex flex-col min-h-0"
      >
        {isLoading ? (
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
          /* Active Message Stream */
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
                  {isGroup ? `Welcome to ${displayName}` : `Conversation with ${displayName}`}
                </p>
                <p className="text-[11px] text-relay-text-muted">
                  {isGroup
                    ? 'This is the start of this group conversation.'
                    : `This is the start of your message history with ${displayName}.`}
                </p>
              </div>
            )}

            {/* Message List */}
            {messages.length > 0 ? (
              <div className="space-y-1">
                {messages.map((message) => {
                  const isOwn = message.senderId === currentUserId;
                  const senderName = isGroup && !isOwn
                    ? getMemberName(groupId, message.senderId) || message.senderName || `Member (${message.senderId?.slice(0, 8)})`
                    : undefined;

                  return (
                    <MessageItem
                      key={message.id}
                      message={message}
                      isOwn={isOwn}
                      senderName={senderName}
                      onRetry={handleRetry}
                      onDiscard={handleDiscard}
                    />
                  );
                })}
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

      {/* Active Typing Indicator Bar */}
      {isPeerTyping && (
        <div className="px-4 py-1.5 flex items-center gap-2 text-xs text-relay-accent bg-relay-surface border-t border-relay-border shrink-0">
          <div className="flex gap-1 items-center">
            <span className="w-1.5 h-1.5 rounded-full bg-relay-accent animate-bounce" style={{ animationDelay: '0ms' }} />
            <span className="w-1.5 h-1.5 rounded-full bg-relay-accent animate-bounce" style={{ animationDelay: '150ms' }} />
            <span className="w-1.5 h-1.5 rounded-full bg-relay-accent animate-bounce" style={{ animationDelay: '300ms' }} />
          </div>
          <span className="text-[11px] font-medium italic">{typingLabel}</span>
        </div>
      )}

      {/* Interactive Message Composer */}
      <MessageComposer
        onSend={handleSend}
        onTyping={() => notifyTyping({ isGroup, targetId: isGroup ? groupId : userId })}
        onStopTyping={() => notifyStopTyping({ isGroup, targetId: isGroup ? groupId : userId })}
        disabled={isLoading}
        isConnected={isConnected}
      />

      {/* Group Members Modal */}
      {isGroup && (
        <GroupMembersModal
          isOpen={isMembersModalOpen}
          onClose={() => setIsMembersModalOpen(false)}
          groupId={groupId}
        />
      )}
    </div>
  );
}
