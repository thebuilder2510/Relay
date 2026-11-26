import React from 'react';
import { Check, CheckCheck, Loader2, AlertCircle, AlertTriangle, RefreshCw, Trash2 } from 'lucide-react';
import { isRetryableError } from '../../hooks/useDirectMessages';

/**
 * Precision Slate Message Bubble Component
 *
 * @param {Object} props
 * @param {Object} props.message - Normalized message object
 * @param {boolean} props.isOwn - Whether the message was sent by the authenticated user
 * @param {string} [props.senderName] - Display name of sender (for group messages)
 * @param {Function} [props.onRetry] - Callback to retry sending an interrupted/failed message
 * @param {Function} [props.onDiscard] - Callback to discard an interrupted/failed message from the queue
 */
export default function MessageItem({ message, isOwn, senderName, onRetry, onDiscard }) {
  const { id, content, createdAt, status, error, deliveredAt, readAt } = message;

  // Format timestamp (e.g. "10:15 AM")
  const formatTime = (isoString) => {
    if (!isoString) return '';
    try {
      const date = new Date(isoString);
      if (isNaN(date.getTime())) return '';
      return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    } catch {
      return '';
    }
  };

  const isInterrupted = status === 'interrupted';
  const isFailed = status === 'failed';
  const isSending = status === 'sending';
  const canRetry = (isInterrupted || (isFailed && isRetryableError(error?.code))) && typeof onRetry === 'function';

  return (
    <div className={`flex flex-col ${isOwn ? 'items-end' : 'items-start'} mb-3 group`}>
      <div
        className={`relative px-3.5 py-2 max-w-[85%] sm:max-w-[75%] rounded-2xl break-words text-sm shadow-sm transition-all ${
          isOwn
            ? isInterrupted
              ? 'bg-relay-elevated border border-relay-status-warning/40 text-relay-text-primary rounded-br-sm'
              : isFailed
              ? 'bg-relay-elevated border border-relay-status-error/40 text-relay-text-primary rounded-br-sm'
              : 'bg-relay-accent text-white rounded-br-sm'
            : 'bg-relay-elevated border border-relay-border text-relay-text-primary rounded-bl-sm'
        }`}
      >
        {/* Group Sender Name */}
        {!isOwn && senderName && (
          <span className="block text-xs font-semibold text-relay-accent mb-1 select-none">
            {senderName}
          </span>
        )}

        {/* Message Content */}
        <p className="whitespace-pre-wrap leading-relaxed select-text">{content}</p>

        {/* Footer Meta: Timestamp & Status Indicator */}
        <div
          className={`flex items-center justify-end gap-1.5 mt-1 select-none ${
            isOwn && !isInterrupted && !isFailed ? 'text-white/70' : 'text-relay-text-muted'
          }`}
        >
          <span className="text-[10px] font-mono tracking-tight">{formatTime(createdAt)}</span>

          {isOwn && (
            <span className="inline-flex items-center">
              {isSending && (
                <Loader2
                  className="w-3 h-3 animate-spin text-white/80"
                  title="Sending..."
                />
              )}
              {status === 'sent' && (
                readAt ? (
                  <CheckCheck
                    className="w-3.5 h-3.5 text-sky-400"
                    title="Read"
                  />
                ) : deliveredAt ? (
                  <CheckCheck
                    className="w-3.5 h-3.5 text-white/80"
                    title="Delivered"
                  />
                ) : (
                  <Check
                    className="w-3 h-3 text-white/90"
                    title="Sent"
                  />
                )
              )}
              {isInterrupted && (
                <AlertTriangle
                  className="w-3 h-3 text-relay-status-warning"
                  title="Interrupted"
                />
              )}
              {isFailed && (
                <AlertCircle
                  className="w-3 h-3 text-relay-status-error"
                  title="Failed"
                />
              )}
            </span>
          )}
        </div>
      </div>

      {/* Interrupted or Failed Action Tray */}
      {(isInterrupted || isFailed) && (
        <div className="flex items-center gap-2 mt-1 px-1 text-xs">
          <span
            className={`text-[11px] font-medium leading-none ${
              isInterrupted ? 'text-relay-status-warning' : 'text-relay-status-error'
            }`}
          >
            {error?.message || (isInterrupted ? 'Sending interrupted — connection lost' : 'Failed to send')}
          </span>

          {canRetry ? (
            <button
              type="button"
              onClick={() => onRetry(id)}
              className="inline-flex items-center gap-1 text-[11px] font-medium text-relay-accent hover:text-relay-accent-hover hover:underline transition-colors focus-visible:outline-none"
              title="Retry sending message"
            >
              <RefreshCw className="w-3 h-3" />
              <span>Retry</span>
            </button>
          ) : isFailed ? (
            <span className="text-[10px] text-relay-text-muted italic">(Cannot retry)</span>
          ) : null}

          {typeof onDiscard === 'function' && (
            <button
              type="button"
              onClick={() => onDiscard(id)}
              className="inline-flex items-center gap-1 text-[11px] font-medium text-relay-text-muted hover:text-relay-status-error hover:underline transition-colors focus-visible:outline-none ml-1"
              title="Discard message"
            >
              <Trash2 className="w-3 h-3" />
              <span>Discard</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
