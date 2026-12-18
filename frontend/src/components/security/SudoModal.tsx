import React, { useEffect, useRef, useState } from 'react';
import { KeyRound, Loader2, ShieldAlert, Smartphone } from 'lucide-react';
import { toast } from 'sonner';
import { api, registerSudoPromptHandler } from '@/api/client';
import { useAuthStore } from '@/stores/authStore';
import { Dialog } from '@/components/ui/Dialog';

interface SudoModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onVerified: () => void;
  title?: string;
  description?: string;
}

export const SudoModal: React.FC<SudoModalProps> = ({
  open,
  onOpenChange,
  onVerified,
  title = 'Confirmación de seguridad (Modo Sudo)',
  description = 'Para continuar con esta acción sensible, confirma tu identidad.',
}) => {
  const user = useAuthStore((s) => s.user);
  const setSudoExpiresAt = useAuthStore((s) => s.setSudoExpiresAt);
  const hasTotp = Boolean(user?.totp_enabled);

  const [method, setMethod] = useState<'password' | 'totp'>('password');
  const [password, setPassword] = useState('');
  const [totpCode, setTotpCode] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setMethod('password');
      setPassword('');
      setTotpCode('');
      setError(null);
    }
  }, [open]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const res = await api.postAuthSudo(
        method === 'totp'
          ? { totp_code: totpCode.trim() }
          : { password }
      );
      setSudoExpiresAt(res.sudo_expires_at);
      toast.success('Identidad confirmada (Modo Sudo activo 10 min)');
      onOpenChange(false);
      onVerified();
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'No se pudo verificar tu identidad'
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange} title={title} maxWidthClass="max-w-md">
      <form onSubmit={handleSubmit} className="space-y-4">
        <div className="flex items-start gap-3 p-3 rounded-xl bg-amber-500/10 border border-amber-500/20 text-xs">
          <ShieldAlert className="w-4 h-4 text-amber-500 shrink-0 mt-0.5" />
          <p className="text-muted-foreground leading-relaxed">{description}</p>
        </div>

        {hasTotp && (
          <div className="grid grid-cols-2 gap-1.5 p-1 rounded-xl bg-muted/60 border text-xs">
            <button
              type="button"
              onClick={() => {
                setMethod('password');
                setError(null);
              }}
              className={`inline-flex items-center justify-center gap-1.5 py-1.5 rounded-lg font-medium transition-colors ${
                method === 'password'
                  ? 'bg-background text-foreground shadow-sm'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              <KeyRound className="w-3.5 h-3.5" />
              Contraseña
            </button>
            <button
              type="button"
              onClick={() => {
                setMethod('totp');
                setError(null);
              }}
              className={`inline-flex items-center justify-center gap-1.5 py-1.5 rounded-lg font-medium transition-colors ${
                method === 'totp'
                  ? 'bg-background text-foreground shadow-sm'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              <Smartphone className="w-3.5 h-3.5" />
              Código 2FA
            </button>
          </div>
        )}

        {error && (
          <div className="p-3 rounded-xl bg-destructive/10 border border-destructive/20 text-xs text-destructive font-medium">
            {error}
          </div>
        )}

        {method === 'password' ? (
          <div>
            <label className="block text-xs font-medium text-muted-foreground mb-1.5">
              Contraseña actual
            </label>
            <input
              type="password"
              required
              autoFocus
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="••••••••••••"
              className="w-full rounded-xl border bg-background px-3.5 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-primary"
            />
          </div>
        ) : (
          <div>
            <label className="block text-xs font-medium text-muted-foreground mb-1.5">
              Código TOTP (6 dígitos)
            </label>
            <input
              type="text"
              inputMode="numeric"
              pattern="[0-9]{6}"
              maxLength={6}
              required
              autoFocus
              value={totpCode}
              onChange={(e) => setTotpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
              placeholder="000000"
              className="w-full rounded-xl border bg-background px-3.5 py-2.5 text-center text-lg font-mono tracking-[0.35em] focus:outline-none focus:ring-2 focus:ring-primary"
            />
          </div>
        )}

        <div className="flex justify-end gap-2 pt-2">
          <button
            type="button"
            onClick={() => onOpenChange(false)}
            className="px-4 py-2 rounded-xl border text-sm font-medium hover:bg-accent"
          >
            Cancelar
          </button>
          <button
            type="submit"
            disabled={submitting}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-primary text-primary-foreground text-sm font-semibold disabled:opacity-50"
          >
            {submitting && <Loader2 className="w-4 h-4 animate-spin" />}
            Confirmar
          </button>
        </div>
      </form>
    </Dialog>
  );
};

export const GlobalSudoHost: React.FC = () => {
  const [open, setOpen] = useState(false);
  const resolverRef = useRef<((ok: boolean) => void) | null>(null);
  const verifiedRef = useRef(false);

  useEffect(() => {
    registerSudoPromptHandler(
      () =>
        new Promise<boolean>((resolve) => {
          verifiedRef.current = false;
          resolverRef.current = resolve;
          setOpen(true);
        })
    );
    return () => {
      registerSudoPromptHandler(null);
      if (resolverRef.current) {
        resolverRef.current(false);
        resolverRef.current = null;
      }
    };
  }, []);

  return (
    <SudoModal
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen);
        if (!nextOpen && !verifiedRef.current && resolverRef.current) {
          const resolve = resolverRef.current;
          resolverRef.current = null;
          resolve(false);
        }
      }}
      onVerified={() => {
        verifiedRef.current = true;
        if (resolverRef.current) {
          const resolve = resolverRef.current;
          resolverRef.current = null;
          resolve(true);
        }
      }}
    />
  );
};
