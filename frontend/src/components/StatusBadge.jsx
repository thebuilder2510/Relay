import React from 'react';

export default function StatusBadge({ status = 'offline', label, className = '' }) {
  const statusStyles = {
    online: 'bg-relay-status-online/15 text-relay-status-online border-relay-status-online/30',
    offline: 'bg-relay-text-muted/15 text-relay-text-muted border-relay-text-muted/30',
    away: 'bg-relay-status-warning/15 text-relay-status-warning border-relay-status-warning/30',
    read: 'bg-relay-status-read/15 text-relay-status-read border-relay-status-read/30',
    error: 'bg-relay-status-error/15 text-relay-status-error border-relay-status-error/30',
  };

  const dotStyles = {
    online: 'bg-relay-status-online',
    offline: 'bg-relay-text-muted',
    away: 'bg-relay-status-warning',
    read: 'bg-relay-status-read',
    error: 'bg-relay-status-error',
  };

  const displayLabel = label || status.charAt(0).toUpperCase() + status.slice(1);

  return (
    <span
      className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-medium border ${
        statusStyles[status] || statusStyles.offline
      } ${className}`}
    >
      <span className={`w-1.5 h-1.5 rounded-full ${dotStyles[status] || dotStyles.offline}`} />
      <span>{displayLabel}</span>
    </span>
  );
}
