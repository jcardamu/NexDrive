import React, { useEffect, useRef } from 'react';

export interface OtpCodeInputProps {
  id?: string;
  value: string;
  onChange: (code: string) => void;
  onComplete?: (code: string) => void;
  length?: number;
  disabled?: boolean;
  autoFocus?: boolean;
  className?: string;
  ariaLabelPrefix?: string;
  'data-testid'?: string;
}

/**
 * Accessible 6-box monospace OTP input supporting typing, backspace,
 * left/right arrow navigation, full-code paste, `one-time-code` autocomplete,
 * and optional `onComplete` auto-submit callback.
 */
export const OtpCodeInput: React.FC<OtpCodeInputProps> = ({
  id,
  value,
  onChange,
  onComplete,
  length = 6,
  disabled = false,
  autoFocus = false,
  className = '',
  ariaLabelPrefix = 'Dígito',
  'data-testid': dataTestId,
}) => {
  const inputsRef = useRef<Array<HTMLInputElement | null>>([]);
  const lastCompletedRef = useRef<string | null>(null);

  const digits = Array.from({ length }, (_, idx) => value[idx] ?? '');

  useEffect(() => {
    if (value.length < length) {
      lastCompletedRef.current = null;
    }
  }, [value, length]);

  useEffect(() => {
    if (autoFocus && !disabled) {
      inputsRef.current[0]?.focus();
    }
  }, [autoFocus, disabled]);

  const emitCode = (nextRaw: string) => {
    const cleaned = nextRaw.replace(/\D/g, '').slice(0, length);
    onChange(cleaned);
    if (cleaned.length === length && onComplete && lastCompletedRef.current !== cleaned) {
      lastCompletedRef.current = cleaned;
      onComplete(cleaned);
    }
  };

  const focusIndex = (idx: number) => {
    const clamped = Math.max(0, Math.min(length - 1, idx));
    const el = inputsRef.current[clamped];
    if (el) {
      el.focus();
      el.select();
    }
  };

  const handleChange = (idx: number, raw: string) => {
    const onlyDigits = raw.replace(/\D/g, '');
    if (!onlyDigits) {
      const nextArr = [...digits];
      nextArr[idx] = '';
      emitCode(nextArr.join(''));
      return;
    }

    // Handle multi-digit paste/autofill routed into a single box
    if (onlyDigits.length > 1) {
      const merged = (
        digits.slice(0, idx).join('') +
        onlyDigits +
        digits.slice(idx + onlyDigits.length).join('')
      ).slice(0, length);
      emitCode(merged);
      focusIndex(Math.min(length - 1, idx + onlyDigits.length));
      return;
    }

    const nextArr = [...digits];
    nextArr[idx] = onlyDigits[0];
    emitCode(nextArr.join(''));
    if (idx < length - 1) {
      focusIndex(idx + 1);
    }
  };

  const handleKeyDown = (idx: number, e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Backspace') {
      e.preventDefault();
      if (digits[idx]) {
        const nextArr = [...digits];
        nextArr[idx] = '';
        emitCode(nextArr.join(''));
      } else if (idx > 0) {
        const nextArr = [...digits];
        nextArr[idx - 1] = '';
        emitCode(nextArr.join(''));
        focusIndex(idx - 1);
      }
      return;
    }
    if (e.key === 'Delete') {
      e.preventDefault();
      const nextArr = [...digits];
      nextArr[idx] = '';
      emitCode(nextArr.join(''));
      return;
    }
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      focusIndex(idx - 1);
      return;
    }
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      focusIndex(idx + 1);
      return;
    }
    if (e.key === 'Home') {
      e.preventDefault();
      focusIndex(0);
      return;
    }
    if (e.key === 'End') {
      e.preventDefault();
      focusIndex(length - 1);
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    e.preventDefault();
    const pasted = e.clipboardData.getData('text').replace(/\D/g, '').slice(0, length);
    if (!pasted) return;
    emitCode(pasted);
    focusIndex(Math.min(length - 1, pasted.length - 1));
  };

  return (
    <div
      className={`flex items-center justify-center gap-2 ${className}`}
      data-testid={dataTestId}
    >
      {digits.map((digit, idx) => (
        <input
          key={idx}
          ref={(el) => {
            inputsRef.current[idx] = el;
          }}
          id={idx === 0 ? id : undefined}
          type="text"
          inputMode="numeric"
          autoComplete={idx === 0 ? 'one-time-code' : 'off'}
          pattern="[0-9]*"
          maxLength={idx === 0 ? length : 1}
          disabled={disabled}
          value={digit}
          aria-label={`${ariaLabelPrefix} ${idx + 1} de ${length}`}
          onFocus={(e) => e.currentTarget.select()}
          onChange={(e) => handleChange(idx, e.target.value)}
          onKeyDown={(e) => handleKeyDown(idx, e)}
          onPaste={handlePaste}
          className="w-10 h-12 sm:w-11 sm:h-12 rounded-xl border border-input bg-background text-center font-mono text-lg sm:text-xl font-semibold text-foreground shadow-sm transition-all focus:outline-none focus:ring-2 focus:ring-primary focus:border-primary disabled:opacity-50"
        />
      ))}
    </div>
  );
};
