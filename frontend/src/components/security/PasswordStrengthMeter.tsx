import React, { useEffect, useMemo, useState } from 'react';
import { CheckCircle2, Circle, XCircle } from 'lucide-react';

interface PasswordStrengthMeterProps {
  password: string;
  email?: string;
  name?: string;
  minLength?: number;
  showChecklist?: boolean;
}

type ZxcvbnFn = (password: string, userInputs?: string[]) => { score: 0 | 1 | 2 | 3 | 4 };

let cachedZxcvbn: ZxcvbnFn | null = null;
let zxcvbnLoadPromise: Promise<ZxcvbnFn> | null = null;

function loadZxcvbn(): Promise<ZxcvbnFn> {
  if (cachedZxcvbn) return Promise.resolve(cachedZxcvbn);
  if (!zxcvbnLoadPromise) {
    zxcvbnLoadPromise = import('zxcvbn').then((mod) => {
      const fn = (mod.default ?? mod) as unknown as ZxcvbnFn;
      cachedZxcvbn = fn;
      return fn;
    });
  }
  return zxcvbnLoadPromise;
}

const SCORE_LABELS: Record<0 | 1 | 2 | 3 | 4, string> = {
  0: 'Muy débil',
  1: 'Débil',
  2: 'Aceptable',
  3: 'Fuerte',
  4: 'Muy fuerte',
};

function checkPasswordMatchesUser(
  password: string,
  email?: string,
  name?: string
): boolean {
  if (!password) return false;
  const lower = password.toLowerCase();
  const normalizedEmail = (email ?? '').trim().toLowerCase();
  if (normalizedEmail) {
    if (normalizedEmail.length >= 3 && lower.includes(normalizedEmail)) {
      return true;
    }
    const localPart = normalizedEmail.split('@')[0] ?? '';
    if (localPart.length >= 3 && lower.includes(localPart)) {
      return true;
    }
  }
  const tokens = (name ?? '')
    .trim()
    .toLowerCase()
    .split(/[\s._-]+/)
    .filter((t) => t.length >= 3);
  for (const tok of tokens) {
    if (lower.includes(tok)) {
      return true;
    }
  }
  return false;
}

function estimateHeuristicScore(
  password: string,
  classCount: number,
  minLen: number,
  matchesUser: boolean
): 0 | 1 | 2 | 3 | 4 {
  if (!password) return 0;
  if (matchesUser) return 0;
  let score = 0;
  if (password.length >= 8) score += 1;
  if (password.length >= minLen) score += 1;
  if (classCount >= 3) score += 1;
  if (password.length >= minLen + 4 && classCount >= 4) score += 1;
  return Math.min(4, score) as 0 | 1 | 2 | 3 | 4;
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
  const [zxcvbnFn, setZxcvbnFn] = useState<ZxcvbnFn | null>(() => cachedZxcvbn);

  useEffect(() => {
    if (!password || zxcvbnFn) return;
    let cancelled = false;
    void loadZxcvbn().then((fn) => {
      if (!cancelled) setZxcvbnFn(() => fn);
    });
    return () => {
      cancelled = true;
    };
  }, [password, zxcvbnFn]);

  const result = useMemo(() => {
    const hasLower = /[a-z]/.test(password);
    const hasUpper = /[A-Z]/.test(password);
    const hasDigit = /\d/.test(password);
    const hasSymbol = /[^A-Za-z0-9]/.test(password);
    const classCount = [hasLower, hasUpper, hasDigit, hasSymbol].filter(Boolean).length;
    const meetsMinLength = password.length >= minLength && password.length <= 256;
    const hasThreeClasses = classCount >= 3;
    const matchesUser = checkPasswordMatchesUser(password, email, name);
    const notMatchesUser = password.length > 0 && !matchesUser;

    let rawScore: 0 | 1 | 2 | 3 | 4 = 0;
    if (password.length > 0) {
      if (zxcvbnFn) {
        const inputs: string[] = [];
        if (email) inputs.push(email);
        if (name) inputs.push(name);
        rawScore = zxcvbnFn(password, inputs).score;
      } else {
        rawScore = estimateHeuristicScore(password, classCount, minLength, matchesUser);
      }
    }

    return {
      score: rawScore,
      label: SCORE_LABELS[rawScore],
      checks: {
        minLength: meetsMinLength,
        hasThreeClasses,
        classCount,
        notMatchesUser,
      },
    };
  }, [password, email, name, minLength, zxcvbnFn]);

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
