import React from 'react';

export default function EmptyState({
  icon: Icon,
  title,
  description,
  action,
  className = '',
}) {
  return (
    <div
      className={`flex flex-col items-center justify-center text-center p-8 max-w-sm mx-auto select-none ${className}`}
    >
      {Icon && (
        <div className="w-12 h-12 rounded-xl bg-relay-elevated border border-relay-border flex items-center justify-center text-relay-accent mb-4">
          <Icon className="w-6 h-6" />
        </div>
      )}
      {title && (
        <h3 className="text-base font-semibold text-relay-text-primary mb-1 tracking-tight">
          {title}
        </h3>
      )}
      {description && (
        <p className="text-sm text-relay-text-secondary leading-relaxed mb-6">
          {description}
        </p>
      )}
      {action && <div className="mt-2">{action}</div>}
    </div>
  );
}
