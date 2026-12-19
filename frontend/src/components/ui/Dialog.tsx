import React, { useRef } from 'react';
import * as RadixDialog from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import { cn } from '@/lib/format';

interface DialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title?: string;
  description?: string;
  children: React.ReactNode;
  maxWidthClass?: string;
  hideClose?: boolean;
}

export const Dialog: React.FC<DialogProps> = ({
  open,
  onOpenChange,
  title,
  description,
  children,
  maxWidthClass = 'max-w-lg',
  hideClose = false,
}) => {
  const contentRef = useRef<HTMLDivElement | null>(null);

  const handleOpenAutoFocus = (e: Event) => {
    const target = contentRef.current?.querySelector<HTMLElement>(
      '[data-autofocus="true"]:not([disabled])'
    );
    if (!target) return;
    e.preventDefault();
    target.focus();
    if (
      target instanceof HTMLInputElement &&
      target.dataset.selectStem === 'true'
    ) {
      const val = target.value;
      const dotIdx = val.lastIndexOf('.');
      if (dotIdx > 0) {
        target.setSelectionRange(0, dotIdx);
      } else {
        target.select();
      }
    }
  };

  return (
    <RadixDialog.Root open={open} onOpenChange={onOpenChange}>
      <RadixDialog.Portal>
        <RadixDialog.Overlay className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs animate-in fade-in-0" />
        <RadixDialog.Content
          ref={contentRef}
          onOpenAutoFocus={handleOpenAutoFocus}
          className={cn(
            'fixed left-1/2 top-1/2 z-50 w-[calc(100vw-2rem)] -translate-x-1/2 -translate-y-1/2 rounded-2xl border bg-card text-card-foreground shadow-2xl p-6 focus:outline-none max-h-[90vh] flex flex-col',
            maxWidthClass
          )}
        >
          {(title || !hideClose) && (
            <div className="flex items-start justify-between gap-4 mb-4">
              <div className="min-w-0">
                {title && (
                  <RadixDialog.Title className="text-lg font-semibold leading-tight truncate">
                    {title}
                  </RadixDialog.Title>
                )}
                {description && (
                  <RadixDialog.Description className="text-xs text-muted-foreground mt-1">
                    {description}
                  </RadixDialog.Description>
                )}
              </div>
              {!hideClose && (
                <RadixDialog.Close asChild>
                  <button
                    type="button"
                    aria-label="Cerrar"
                    className="p-1.5 rounded-lg text-muted-foreground hover:text-foreground hover:bg-accent transition-colors shrink-0"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </RadixDialog.Close>
              )}
            </div>
          )}
          <div className="flex-1 overflow-y-auto min-h-0">{children}</div>
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
};
