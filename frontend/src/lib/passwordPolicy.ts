import zxcvbn from 'zxcvbn';

export interface PasswordChecks {
  minLength: boolean;
  hasLower: boolean;
  hasUpper: boolean;
  hasDigit: boolean;
  hasSymbol: boolean;
  classCount: number;
  hasThreeClasses: boolean;
  notMatchesUser: boolean;
  isValid: boolean;
}

export interface PasswordStrengthResult {
  score: 0 | 1 | 2 | 3 | 4;
  label: string;
  checks: PasswordChecks;
}

const SCORE_LABELS: Record<0 | 1 | 2 | 3 | 4, string> = {
  0: 'Muy débil',
  1: 'Débil',
  2: 'Aceptable',
  3: 'Fuerte',
  4: 'Muy fuerte',
};

export function checkPasswordMatchesUser(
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

export function evaluatePasswordStrength(
  password: string,
  options?: { email?: string; name?: string; minLength?: number }
): PasswordStrengthResult {
  const minLen = options?.minLength ?? 12;
  const hasLower = /[a-z]/.test(password);
  const hasUpper = /[A-Z]/.test(password);
  const hasDigit = /\d/.test(password);
  const hasSymbol = /[^A-Za-z0-9]/.test(password);
  const classCount = [hasLower, hasUpper, hasDigit, hasSymbol].filter(Boolean).length;
  const minLength = password.length >= minLen && password.length <= 256;
  const hasThreeClasses = classCount >= 3;
  const notMatchesUser =
    password.length > 0 && !checkPasswordMatchesUser(password, options?.email, options?.name);

  const inputs: string[] = [];
  if (options?.email) inputs.push(options.email);
  if (options?.name) inputs.push(options.name);

  const zx = password ? zxcvbn(password, inputs) : { score: 0 as const };
  const rawScore = (password.length === 0 ? 0 : zx.score) as 0 | 1 | 2 | 3 | 4;

  return {
    score: rawScore,
    label: SCORE_LABELS[rawScore],
    checks: {
      minLength,
      hasLower,
      hasUpper,
      hasDigit,
      hasSymbol,
      classCount,
      hasThreeClasses,
      notMatchesUser,
      isValid: minLength && hasThreeClasses && notMatchesUser,
    },
  };
}

export function formatLockoutCountdown(totalSeconds: number): string {
  const clamped = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(clamped / 3600);
  const minutes = Math.floor((clamped % 3600) / 60);
  const seconds = clamped % 60;
  if (hours > 0) {
    return `${hours} h ${String(minutes).padStart(2, '0')} min ${String(seconds).padStart(2, '0')} s`;
  }
  return `${String(minutes).padStart(2, '0')} min ${String(seconds).padStart(2, '0')} s`;
}

export function parseUserAgentSummary(ua: string): { browser: string; os: string } {
  const raw = ua || '';
  let browser = 'Navegador desconocido';
  if (/Edg\//i.test(raw)) browser = 'Edge';
  else if (/OPR\/|Opera/i.test(raw)) browser = 'Opera';
  else if (/Firefox\//i.test(raw)) browser = 'Firefox';
  else if (/Chrome\//i.test(raw) && !/Chromium/i.test(raw)) browser = 'Chrome';
  else if (/Safari\//i.test(raw) && !/Chrome/i.test(raw)) browser = 'Safari';
  else if (/curl\//i.test(raw)) browser = 'cURL';

  let os = 'SO desconocido';
  if (/Windows NT/i.test(raw)) os = 'Windows';
  else if (/Mac OS X|Macintosh/i.test(raw)) os = 'macOS';
  else if (/Android/i.test(raw)) os = 'Android';
  else if (/iPhone|iPad|iPod/i.test(raw)) os = 'iOS';
  else if (/Linux/i.test(raw)) os = 'Linux';

  return { browser, os };
}
