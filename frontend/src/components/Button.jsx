import React from 'react';

export default function Button({
  children,
  variant = 'primary',
  size = 'md',
  isLoading = false,
  disabled = false,
  type = 'button',
  className = '',
  ...props
}) {
  const baseStyles =
    'inline-flex items-center justify-center font-medium rounded-md transition-colors duration-150 select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-relay-accent focus-visible:ring-offset-2 focus-visible:ring-offset-relay-bg disabled:opacity-50 disabled:cursor-not-allowed';

  const variants = {
    primary:
      'bg-relay-accent text-white hover:bg-relay-accent-hover active:bg-[#1158C7]',
    secondary:
      'bg-relay-elevated text-relay-text-primary hover:bg-[#30363D] border border-relay-border active:bg-[#39414A]',
    ghost:
      'text-relay-text-secondary hover:text-relay-text-primary hover:bg-relay-elevated active:bg-[#30363D]',
    danger:
      'bg-relay-status-error/10 text-relay-status-error border border-relay-status-error/30 hover:bg-relay-status-error/20 active:bg-relay-status-error/30',
  };

  const sizes = {
    sm: 'px-2.5 py-1 text-xs gap-1.5',
    md: 'px-3.5 py-2 text-sm gap-2',
    lg: 'px-4 py-2.5 text-base gap-2.5',
  };

  return (
    <button
      type={type}
      disabled={disabled || isLoading}
      className={`${baseStyles} ${variants[variant] || variants.primary} ${sizes[size] || sizes.md} ${className}`}
      {...props}
    >
      {isLoading ? (
        <>
          <span className="w-3.5 h-3.5 border-2 border-current border-t-transparent rounded-full animate-spin" />
          <span>{children}</span>
        </>
      ) : (
        children
      )}
    </button>
  );
}
