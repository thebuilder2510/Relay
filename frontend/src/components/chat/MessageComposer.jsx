import React, { useState, useRef, useEffect } from 'react';
import { Send, AlertCircle } from 'lucide-react';
import Button from '../Button';

const MAX_CHAR_COUNT = 4000;

/**
 * Precision Slate Message Composer Component
 *
 * @param {Object} props
 * @param {Function} props.onSend - Async callback (content) => Promise<{ ok: boolean, error?: any }>
 * @param {Function} [props.onTyping] - Keystroke typing callback
 * @param {Function} [props.onStopTyping] - Stop typing callback
 * @param {boolean} [props.disabled=false]
 * @param {boolean} [props.isConnected=true]
 */
export default function MessageComposer({
  onSend,
  onTyping,
  onStopTyping,
  disabled = false,
  isConnected = true,
}) {
  const [content, setContent] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const textareaRef = useRef(null);

  // Measure Unicode code points accurately
  const codePointCount = [...content].length;
  const isOverLimit = codePointCount > MAX_CHAR_COUNT;
  const canSend = content.trim().length > 0 && !isOverLimit && !disabled && !isSubmitting;

  // Auto-resize textarea height
  useEffect(() => {
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
      textareaRef.current.style.height = `${Math.min(textareaRef.current.scrollHeight, 128)}px`;
    }
  }, [content]);

  // Stop typing on unmount
  useEffect(() => {
    return () => {
      if (onStopTyping) {
        onStopTyping();
      }
    };
  }, [onStopTyping]);

  const handleContentChange = (e) => {
    const val = e.target.value;
    setContent(val);
    if (val.trim().length > 0) {
      if (onTyping) onTyping();
    } else {
      if (onStopTyping) onStopTyping();
    }
  };

  const handleSubmit = async (e) => {
    if (e) e.preventDefault();
    if (!canSend) return;

    const trimmed = content.trim();
    if (onStopTyping) onStopTyping();
    setIsSubmitting(true);

    try {
      await onSend(trimmed);
      setContent('');
      if (textareaRef.current) {
        textareaRef.current.style.height = 'auto';
      }
    } finally {
      setIsSubmitting(false);
      // Keep focus in textarea
      textareaRef.current?.focus();
    }
  };

  const handleKeyDown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSubmit();
    }
  };

  return (
    <footer className="p-3 sm:p-4 bg-relay-surface border-t border-relay-border shrink-0">
      <form onSubmit={handleSubmit} className="max-w-4xl mx-auto space-y-2">
        {/* Connection status indicator (zero offline queuing) */}
        {!isConnected && (
          <div className="flex items-center justify-between px-2.5 py-1 rounded bg-relay-status-warning/10 border border-relay-status-warning/20 text-[11px] text-relay-status-warning">
            <span className="flex items-center gap-1.5 font-medium">
              <span className="w-1.5 h-1.5 rounded-full bg-relay-status-warning animate-pulse" />
              <span>Connection inactive</span>
            </span>
            <span className="text-relay-text-muted">Messages will remain interrupted until connection resumes</span>
          </div>
        )}

        <div className="flex items-end gap-2 bg-relay-elevated border border-relay-border rounded-lg p-2 focus-within:border-relay-accent focus-within:ring-1 focus-within:ring-relay-accent transition-colors">
          <textarea
            ref={textareaRef}
            rows={1}
            value={content}
            onChange={handleContentChange}
            onKeyDown={handleKeyDown}
            disabled={disabled}
            placeholder={isConnected ? 'Type a message... (Enter to send, Shift+Enter for new line)' : 'Type a message... (offline)'}
            className="flex-1 bg-transparent border-0 resize-none text-sm text-relay-text-primary placeholder:text-relay-text-muted focus:outline-none disabled:opacity-60 disabled:cursor-not-allowed py-1.5 px-2 max-h-32 min-h-[36px]"
          />

          <Button
            type="submit"
            size="sm"
            disabled={!canSend}
            isLoading={isSubmitting}
            title={canSend ? 'Send message' : 'Type a message to send'}
            className="shrink-0"
          >
            <Send className="w-3.5 h-3.5" />
          </Button>
        </div>

        {/* Character Count Warning */}
        {codePointCount > 3500 && (
          <div className="flex justify-end text-[11px] px-1">
            <span className={isOverLimit ? 'text-relay-status-error font-medium' : 'text-relay-text-muted font-mono'}>
              {codePointCount} / {MAX_CHAR_COUNT} characters
            </span>
          </div>
        )}
      </form>
    </footer>
  );
}
