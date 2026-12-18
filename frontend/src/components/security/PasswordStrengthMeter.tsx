import React, { useMemo } from 'react';
import { CheckCircle2, Circle, XCircle } from 'lucide-react';
import { evaluatePasswordStrength } from '@/lib/passwordPolicy';

interface PasswordStrengthMeterProps {
  password: string;
  email?: string;
  name?: string;
  minLength?: number;
  showChecklist?: boolean;
}

const SCORE_COLORS: Record<0 | 1 | 2 | 3 | 4, string> = {
  0: 'bg-destructive',
  1: 'bg-orange-500',
  2: 'bg-amber-500',
  3: 'bg-sky-500',
  4: 'bg-emerald-500',
};

const SCORE_TEXT_COLORS: Record<0 | 1 | 2 | 3 | 4, string> = {
  0: 'text-destructive',
  1: 'text-orange-600 dark:text-orange-400',
  2: 'text-amber-600 dark:text-amber-400',
  3: 'text-sky-600 dark:text-sky-400',
  4: 'text-emerald-600 dark:text-emerald-400',
};

export const PasswordStrengthMeter: React.FC<PasswordStrengthMeterProps> = ({
  password,
  email,
  name,
  minLength = 12,
  showChecklist = true,
}) => {
  const result = useMemo(
    () => evaluatePasswordStrength(password, { email, name, minLength }),
    [password, email, name, minLength]
  );

  const hasInput = password.length > 0;
  const activeSegments = hasInput ? result.score + 1 : 0;

  return (
    <div className="space-y-2.5 pt-1">
      <div className="space-y-1">
        <div className="flex items-center justify-between text-[11px]">
          <span className="text-muted-foreground font-medium">Seguridad de la contraseña</span>
          <span
            className={`font-semibold ${
              hasInput ? SCORE_TEXT_COLORS[result.score] : 'text-muted-foreground'
            }`}
          >
            {hasInput ? result.label : 'Sin introducir'}
          </span>
        </div>
        <div className="grid grid-cols-5 gap-1.5">
          {[0, 1, 2, 3, 4].map((seg) => (
            <div
              key={seg}
              className={`h-1.5 rounded-full transition-colors ${
                seg < activeSegments ? SCORE_COLORS[result.score] : 'bg-muted'
              }`}
            />
          ))}
        </div>
      </div>

      {showChecklist && (
        <ul className="space-y-1 text-[11px]">
          <ChecklistRow
            passed={result.checks.minLength}
            hasInput={hasInput}
            label={`Mínimo ${minLength} caracteres`}
          />
          <ChecklistRow
            passed={result.checks.hasThreeClasses}
            hasInput={hasInput}
            label={`Al menos 3 tipos: mayúsculas, minúsculas, números o símbolos (${result.checks.classCount}/4)`}
          />
          <ChecklistRow
            passed={result.checks.notMatchesUser}
            hasInput={hasInput}
            label="No coincide con tu correo electrónico ni nombre"
          />
        </ul>
      )}
    </div>
  );
};

const ChecklistRow: React.FC<{
  passed: boolean;
  hasInput: boolean;
  label: string;
}> = ({ passed, hasInput, label }) => {
  return (
    <li
      className={`flex items-center gap-1.5 ${
        !hasInput
          ? 'text-muted-foreground'
          : passed
            ? 'text-emerald-600 dark:text-emerald-400'
            : 'text-destructive'
      }`}
    >
      {!hasInput ? (
        <Circle className="w-3.5 h-3.5 shrink-0 opacity-60" />
      ) : passed ? (
        <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
      ) : (
        <XCircle className="w-3.5 h-3.5 shrink-0" />
      )}
      <span>{label}</span>
    </li>
  );
};
