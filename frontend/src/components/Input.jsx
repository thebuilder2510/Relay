import React from 'react';

export default function Input({
  label,
  error,
  helperText,
  leadingIcon: LeadingIcon,
  trailingIcon: TrailingIcon,
  id,
  disabled = false,
  className = '',
  ...props
}) {
  const inputId = id || (label ? label.toLowerCase().replace(/\s+/g, '-') : undefined);

  return (
    <div className="w-full">
      {label && (
        <label
          htmlFor={inputId}
          className="block text-xs font-medium text-relay-text-secondary mb-1.5"
        >
          {label}
        </label>
      )}
      <div className="relative flex items-center">
        {LeadingIcon && (
          <div className="absolute left-3 flex items-center pointer-events-none text-relay-text-muted">
            <LeadingIcon className="w-4 h-4" />
          </div>
        )}
        <input
          id={inputId}
          disabled={disabled}
          className={`w-full bg-relay-elevated border rounded-md py-2 text-sm text-relay-text-primary placeholder:text-relay-text-muted transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-relay-accent focus-visible:ring-offset-2 focus-visible:ring-offset-relay-bg disabled:opacity-50 disabled:cursor-not-allowed ${
            LeadingIcon ? 'pl-9' : 'pl-3'
          } ${TrailingIcon ? 'pr-9' : 'pr-3'} ${
            error
              ? 'border-relay-status-error focus-visible:ring-relay-status-error'
              : 'border-relay-border hover:border-[#484F58]'
          } ${className}`}
          {...props}
        />
        {TrailingIcon && (
          <div className="absolute right-3 flex items-center pointer-events-none text-relay-text-muted">
            <TrailingIcon className="w-4 h-4" />
          </div>
        )}
      </div>
      {error ? (
        <p className="text-xs text-relay-status-error mt-1">{error}</p>
      ) : helperText ? (
        <p className="text-xs text-relay-text-muted mt-1">{helperText}</p>
      ) : null}
    </div>
  );
}
