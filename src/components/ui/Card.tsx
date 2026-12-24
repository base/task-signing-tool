import React from 'react';

/** Spread onto the primary native control inside an `interactive` Card so Card renders its `:focus-visible` ring. */
export const CARD_ACTION_PROPS = { 'data-card-action': '' } as const;

type CardBaseProps = Omit<React.HTMLAttributes<HTMLDivElement>, 'onClick'> & {
  padding?: 'sm' | 'md' | 'lg';
  selected?: boolean;
};

type CardProps = CardBaseProps &
  (
    | {
        interactive: true;
        onClick?: never;
      }
    | {
        interactive?: false;
        onClick?: React.MouseEventHandler<HTMLDivElement>;
      }
  );

export const Card = ({
  children,
  padding = 'md',
  interactive = false,
  selected = false,
  className = '',
  ...props
}: CardProps) => {
  const baseStyles =
    'bg-[var(--cds-surface)] border rounded-2xl transition-all duration-200 overflow-hidden';

  const interactiveStyles = interactive
    ? 'relative cursor-pointer hover:shadow-md hover:border-[var(--cds-text-secondary)] hover:-translate-y-0.5 has-[[data-card-action]:focus-visible]:ring-2 has-[[data-card-action]:focus-visible]:ring-[var(--cds-primary)] has-[[data-card-action]:focus-visible]:ring-offset-2'
    : 'shadow-sm';

  const selectedStyles = selected
    ? 'border-[var(--cds-primary)] ring-1 ring-[var(--cds-primary)] bg-blue-50/30 shadow-md'
    : 'border-[var(--cds-border)]';

  const paddingStyles = {
    sm: 'p-4',
    md: 'p-6',
    lg: 'p-8',
  };

  return (
    <div
      className={`${baseStyles} ${interactiveStyles} ${selectedStyles} ${paddingStyles[padding]} ${className}`}
      {...props}
    >
      {children}
    </div>
  );
};
