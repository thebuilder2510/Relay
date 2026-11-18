import React from 'react';
import { Users } from 'lucide-react';

export default function Avatar({
  name = '',
  size = 'md',
  isGroup = false,
  isOnline = false,
  className = '',
}) {
  const sizeClasses = {
    sm: 'w-7 h-7 text-xs',
    md: 'w-9 h-9 text-xs',
    lg: 'w-11 h-11 text-sm',
    xl: 'w-14 h-14 text-base',
  };

  const dotSizes = {
    sm: 'w-2 h-2',
    md: 'w-2.5 h-2.5',
    lg: 'w-3 h-3',
    xl: 'w-3.5 h-3.5',
  };

  const getInitials = (str) => {
    if (!str) return '?';
    const parts = str.trim().split(/\s+/);
    if (parts.length >= 2) {
      return (parts[0][0] + parts[1][0]).toUpperCase();
    }
    return str.slice(0, 2).toUpperCase();
  };

  return (
    <div className={`relative inline-flex items-center justify-center shrink-0 ${className}`}>
      <div
        className={`${
          sizeClasses[size] || sizeClasses.md
        } rounded-full flex items-center justify-center font-medium select-none ${
          isGroup
            ? 'bg-relay-elevated text-relay-accent border border-relay-border'
            : 'bg-[#1F2937] text-relay-text-primary border border-relay-border'
        }`}
      >
        {isGroup ? (
          <Users className="w-1/2 h-1/2" />
        ) : (
          <span>{getInitials(name)}</span>
        )}
      </div>

      {isOnline && !isGroup && (
        <span
          className={`absolute bottom-0 right-0 ${
            dotSizes[size] || dotSizes.md
          } rounded-full bg-relay-status-online ring-2 ring-relay-surface`}
          aria-label="Online"
        />
      )}
    </div>
  );
}
