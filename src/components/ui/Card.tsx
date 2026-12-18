import React from 'react';

interface CardProps extends React.HTMLAttributes<HTMLDivElement> {
  padding?: 'sm' | 'md' | 'lg';
  interactive?: boolean;
  selected?: boolean;
}

export const Card = ({
  children,
  padding = 'md',
  interactive = false,
  selected = false,
  className = '',
  onClick,
  onKeyDown,
  role,
  tabIndex,
  ...props
}: CardProps) => {
  const isInteractiveButton = interactive && Boolean(onClick);

  const baseStyles =
    'bg-[var(--cds-surface)] border rounded-2xl transition-all duration-200 overflow-hidden';

  const interactiveStyles = interactive
    ? 'cursor-pointer hover:shadow-md hover:border-[var(--cds-text-secondary)] hover:-translate-y-0.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--cds-primary)] focus-visible:ring-offset-2'
    : 'shadow-sm';

  const selectedStyles = selected
    ? 'border-[var(--cds-primary)] ring-1 ring-[var(--cds-primary)] bg-blue-50/30 shadow-md'
    : 'border-[var(--cds-border)]';

  const paddingStyles = {
    sm: 'p-4',
    md: 'p-6',
    lg: 'p-8',
  };

  const handleKeyDown: React.KeyboardEventHandler<HTMLDivElement> = event => {
    onKeyDown?.(event);
    if (!isInteractiveButton || event.defaultPrevented || event.target !== event.currentTarget) {
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      event.currentTarget.click();
    }
  };

  return (
    <div
      className={`${baseStyles} ${interactiveStyles} ${selectedStyles} ${paddingStyles[padding]} ${className}`}
      onClick={onClick}
      onKeyDown={isInteractiveButton || onKeyDown ? handleKeyDown : undefined}
      role={role ?? (isInteractiveButton ? 'button' : undefined)}
      tabIndex={tabIndex ?? (isInteractiveButton ? 0 : undefined)}
      {...props}
    >
      {children}
    </div>
  );
};
