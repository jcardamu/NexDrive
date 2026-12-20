import React, { useEffect, useState } from 'react';
import { Delete, Fingerprint, Lock } from 'lucide-react';
import { checkBiometricAvailability, verifyBiometric } from './nativeAdapter';
import { useMobileStore } from './mobileStore';

interface AppLockScreenProps {
  title?: string;
  subtitle?: string;
  onUnlocked?: () => void;
}

const MAX_ATTEMPTS = 5;
const COOLDOWN_MS = 30_000;

export const AppLockScreen: React.FC<AppLockScreenProps> = ({
  title = 'NexDrive bloqueado',
  subtitle = 'Introduce tu PIN de 6 dígitos o usa biometría',
  onUnlocked,
}) => {
  const lockConfig = useMobileStore((s) => s.lockConfig);
  const verifyAppLockPin = useMobileStore((s) => s.verifyAppLockPin);
  const unlockApp = useMobileStore((s) => s.unlockApp);

  const [pin, setPin] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [attempts, setAttempts] = useState(0);
  const [lockedUntil, setLockedUntil] = useState<number | null>(null);
  const [bioAvailable, setBioAvailable] = useState(false);

  const isCooldown = Boolean(lockedUntil && Date.now() < lockedUntil);

  useEffect(() => {
    let mounted = true;
    void checkBiometricAvailability().then((ok) => {
      if (mounted) setBioAvailable(ok);
    });
    return () => {
      mounted = false;
    };
  }, []);

  const triggerBiometric = async () => {
    if (!lockConfig.biometricEnabled || !bioAvailable || isCooldown) return;
    const ok = await verifyBiometric('Desbloquea NexDrive');
    if (ok) {
      setError(null);
      setAttempts(0);
      unlockApp();
      onUnlocked?.();
    }
  };

  useEffect(() => {
    if (bioAvailable && lockConfig.biometricEnabled && !isCooldown) {
      void triggerBiometric();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bioAvailable]);

  const handleDigit = async (digit: string) => {
    if (isCooldown || pin.length >= 6) return;
    setError(null);
    const next = `${pin}${digit}`;
    setPin(next);

    if (next.length === 6) {
      const ok = await verifyAppLockPin(next);
      if (ok) {
        setPin('');
        setAttempts(0);
        unlockApp();
        onUnlocked?.();
      } else {
        const nextAttempts = attempts + 1;
        setAttempts(nextAttempts);
        setPin('');
        if (nextAttempts >= MAX_ATTEMPTS) {
          setLockedUntil(Date.now() + COOLDOWN_MS);
          setError('Demasiados intentos. Espera 30 segundos.');
          setAttempts(0);
        } else {
          setError(`PIN incorrecto (${MAX_ATTEMPTS - nextAttempts} intentos restantes)`);
        }
      }
    }
  };

  const handleBackspace = () => {
    setPin((prev) => prev.slice(0, -1));
  };

  return (
    <div
      className="fixed inset-0 z-[100] bg-background text-foreground flex flex-col items-center justify-between px-6 py-8 select-none"
      style={{
        paddingTop: 'max(2rem, env(safe-area-inset-top))',
        paddingBottom: 'max(2rem, env(safe-area-inset-bottom))',
      }}
    >
      <div className="flex flex-col items-center text-center gap-3 mt-4">
        <div className="w-16 h-16 rounded-3xl bg-primary/15 text-primary flex items-center justify-center">
          <Lock className="w-8 h-8" />
        </div>
        <h1 className="text-xl font-bold tracking-tight">{title}</h1>
        <p className="text-sm text-muted-foreground max-w-xs">{subtitle}</p>

        {/* 6-digit indicators */}
        <div className="flex items-center gap-3 pt-4">
          {Array.from({ length: 6 }).map((_, idx) => (
            <span
              key={idx}
              className={`w-3.5 h-3.5 rounded-full border-2 transition-all ${
                idx < pin.length
                  ? 'bg-primary border-primary scale-110'
                  : 'border-muted-foreground/40 bg-transparent'
              }`}
            />
          ))}
        </div>

        <div className="h-5 pt-1">
          {error && <p className="text-xs font-medium text-destructive">{error}</p>}
        </div>
      </div>

      {/* Numeric Keypad */}
      <div className="w-full max-w-[290px] grid grid-cols-3 gap-4">
        {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((digit) => (
          <button
            key={digit}
            type="button"
            disabled={isCooldown}
            onClick={() => void handleDigit(digit)}
            className="h-16 rounded-full bg-secondary/70 hover:bg-secondary active:scale-95 text-2xl font-semibold transition disabled:opacity-40"
          >
            {digit}
          </button>
        ))}

        {/* Bottom left: Biometric */}
        <button
          type="button"
          onClick={() => void triggerBiometric()}
          disabled={!lockConfig.biometricEnabled || !bioAvailable || isCooldown}
          aria-label="Desbloquear con biometría"
          className="h-16 rounded-full flex items-center justify-center text-primary hover:bg-primary/10 disabled:opacity-25 transition"
        >
          <Fingerprint className="w-7 h-7" />
        </button>

        {/* Zero */}
        <button
          type="button"
          disabled={isCooldown}
          onClick={() => void handleDigit('0')}
          className="h-16 rounded-full bg-secondary/70 hover:bg-secondary active:scale-95 text-2xl font-semibold transition disabled:opacity-40"
        >
          0
        </button>

        {/* Backspace */}
        <button
          type="button"
          onClick={handleBackspace}
          aria-label="Borrar dígito"
          className="h-16 rounded-full flex items-center justify-center text-muted-foreground hover:bg-accent active:scale-95 transition"
        >
          <Delete className="w-6 h-6" />
        </button>
      </div>
    </div>
  );
};
