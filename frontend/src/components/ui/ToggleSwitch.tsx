import React from 'react';
import * as SwitchPrimitive from '@radix-ui/react-switch';

export interface ToggleSwitchProps {
  id?: string;
  name?: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  size?: 'sm' | 'md';
  className?: string;
  'aria-label'?: string;
  'aria-labelledby'?: string;
  'data-testid'?: string;
}

/**
 * High-contrast accessible switch built on Radix UI Switch.
 * Explicitly styled for crisp track and thumb contrast in both light and dark themes.
 */
export const ToggleSwitch = React.forwardRef<
  React.ElementRef<typeof SwitchPrimitive.Root>,
  ToggleSwitchProps
>(
  (
    {
      id,
      name,
      checked,
      onCheckedChange,
      disabled = false,
      size = 'md',
      className = '',
      'aria-label': ariaLabel,
      'aria-labelledby': ariaLabelledBy,
      'data-testid': dataTestId,
    },
    ref
  ) => {
    const trackSize = size === 'sm' ? 'h-5 w-9' : 'h-6 w-11';
    const thumbSize = size === 'sm' ? 'h-4 w-4' : 'h-5 w-5';
    const thumbTranslate =
      size === 'sm'
        ? 'data-[state=checked]:translate-x-[17px] data-[state=unchecked]:translate-x-[1px]'
        : 'data-[state=checked]:translate-x-[21px] data-[state=unchecked]:translate-x-[1px]';

    return (
      <SwitchPrimitive.Root
        ref={ref}
        id={id}
        name={name}
        checked={checked}
        onCheckedChange={onCheckedChange}
        disabled={disabled}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        data-testid={dataTestId}
        className={`peer inline-flex ${trackSize} shrink-0 cursor-pointer items-center rounded-full border-2 border-transparent transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50 data-[state=checked]:bg-primary data-[state=checked]:border-primary data-[state=unchecked]:bg-slate-300 data-[state=unchecked]:border-slate-400/50 dark:data-[state=unchecked]:bg-slate-700 dark:data-[state=unchecked]:border-slate-500/80 ${className}`}
      >
        <SwitchPrimitive.Thumb
          className={`pointer-events-none block ${thumbSize} rounded-full bg-white shadow-md ring-0 transition-transform duration-150 ease-out dark:data-[state=checked]:bg-white dark:data-[state=unchecked]:bg-slate-200 ${thumbTranslate}`}
        />
      </SwitchPrimitive.Root>
    );
  }
);

ToggleSwitch.displayName = 'ToggleSwitch';
