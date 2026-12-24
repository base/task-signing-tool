import React, { useEffect, useRef } from 'react';
import { X } from 'lucide-react';
import { Card } from './Card';

type ModalAccessibleName =
  | { 'aria-label': string; 'aria-labelledby'?: never }
  | { 'aria-labelledby': string; 'aria-label'?: never };

type ModalProps = ModalAccessibleName & {
  isOpen: boolean;
  onClose: () => void;
  children: React.ReactNode;
};

export const Modal = ({
  isOpen,
  onClose,
  children,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
}: ModalProps) => {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const pointerDownOnBackdropRef = useRef(false);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || !isOpen) return;

    const previouslyFocused =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    if (!dialog.open) {
      dialog.showModal();
    }

    return () => {
      if (dialog.open) {
        dialog.close();
      }
      document.body.style.overflow = previousOverflow;
      if (previouslyFocused && previouslyFocused.isConnected) {
        previouslyFocused.focus();
      }
    };
  }, [isOpen]);

  return (
    <dialog
      ref={dialogRef}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      onCancel={event => {
        event.preventDefault();
        onClose();
      }}
      onClose={event => {
        if (isOpen && !event.currentTarget.open) {
          onClose();
        }
      }}
      onPointerDown={event => {
        pointerDownOnBackdropRef.current = event.target === event.currentTarget;
      }}
      onClick={event => {
        const shouldClose =
          pointerDownOnBackdropRef.current && event.target === event.currentTarget;
        pointerDownOnBackdropRef.current = false;
        if (shouldClose) {
          onClose();
        }
      }}
      className="m-auto w-full max-w-lg max-h-[90vh] overflow-visible bg-transparent p-4 border-0 backdrop:bg-black/50 backdrop:backdrop-blur-sm"
    >
      {isOpen ? (
        <Card
          className="relative w-full max-h-[calc(90vh-2rem)] overflow-y-auto shadow-xl bg-white animate-fade-in"
          padding="lg"
        >
          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="absolute top-4 right-4 text-[var(--cds-text-secondary)] hover:text-[var(--cds-text-primary)] transition-colors rounded-md focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--cds-primary)] cursor-pointer"
          >
            <X size={24} aria-hidden="true" />
          </button>

          {children}
        </Card>
      ) : null}
    </dialog>
  );
};
