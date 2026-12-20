import React, { useEffect, useState } from 'react';
import { Check, CheckCircle2, Copy, Loader2, Mail, Terminal } from 'lucide-react';
import { toast } from 'sonner';
import { api, ApiError } from '@/api/client';
import { Dialog } from '@/components/ui/Dialog';
import { useCapabilitiesStore } from '@/stores/capabilitiesStore';

interface ForgotPasswordModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  defaultEmail?: string;
}

/**
 * Forgot password modal (`POST /auth/password/forgot`).
 * Handles `smtp_configured === false` gracefully with the admin CLI command hint.
 */
export const ForgotPasswordModal: React.FC<ForgotPasswordModalProps> = ({
  open,
  onOpenChange,
  defaultEmail = '',
}) => {
  const smtpConfigured = useCapabilitiesStore((s) => s.smtpConfigured);
  const [email, setEmail] = useState(defaultEmail);
  const [submitting, setSubmitting] = useState(false);
  const [sentMessage, setSentMessage] = useState<string | null>(null);
  const [smtpDisabled, setSmtpDisabled] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedCmd, setCopiedCmd] = useState(false);

  useEffect(() => {
    if (open) {
      setEmail(defaultEmail);
      setSentMessage(null);
      setError(null);
      setSmtpDisabled(!smtpConfigured);
    }
  }, [open, defaultEmail, smtpConfigured]);

  const cliHint = `./nexdrive reset-password --user ${email.trim() || '<usuario>'}`;

  const handleCopyCli = async () => {
    try {
      await navigator.clipboard.writeText(cliHint);
      setCopiedCmd(true);
      toast.success('Comando copiado');
      setTimeout(() => setCopiedCmd(false), 1800);
    } catch {
      toast.error('No se pudo copiar');
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const res = await api.postForgotPassword({ email: email.trim() });
      setSentMessage(
        res.message ||
          'Si existe una cuenta asociada a ese correo, hemos enviado un enlace de restablecimiento.'
      );
    } catch (err) {
      if (err instanceof ApiError && (err.status === 503 || err.code === 'SMTP_NOT_CONFIGURED')) {
        setSmtpDisabled(true);
        return;
      }
      setError(err instanceof Error ? err.message : 'No se pudo enviar la solicitud');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Restablecer contraseña"
      description="Recupera el acceso a tu cuenta de NexDrive."
      maxWidthClass="max-w-md"
    >
      {smtpDisabled ? (
        <div className="space-y-4">
          <div className="flex items-start gap-2.5 p-3.5 rounded-xl bg-amber-500/10 border border-amber-500/25 text-xs text-amber-800 dark:text-amber-300 leading-relaxed">
            <Terminal className="w-4 h-4 shrink-0 mt-0.5" />
            <span>
              El correo saliente (SMTP) no está configurado en este servidor. Un administrador puede
              restablecer tu contraseña directamente desde la CLI del servidor (sin desactivar tu
              2FA):
            </span>
          </div>

          <div className="flex items-center gap-2 p-3 rounded-xl border bg-muted/40">
            <code className="flex-1 font-mono text-xs break-all select-all">{cliHint}</code>
            <button
              type="button"
              onClick={() => void handleCopyCli()}
              className="p-1.5 rounded-lg border bg-background hover:bg-accent shrink-0"
              aria-label="Copiar comando"
            >
              {copiedCmd ? (
                <Check className="w-3.5 h-3.5 text-emerald-500" />
              ) : (
                <Copy className="w-3.5 h-3.5" />
              )}
            </button>
          </div>

          <div className="flex justify-end">
            <button
              type="button"
              onClick={() => onOpenChange(false)}
              className="px-4 py-2 rounded-xl bg-primary text-primary-foreground text-sm font-semibold"
            >
              Entendido
            </button>
          </div>
        </div>
      ) : sentMessage ? (
        <div className="space-y-4">
          <div className="flex items-start gap-2.5 p-3.5 rounded-xl bg-emerald-500/10 border border-emerald-500/25 text-xs text-emerald-800 dark:text-emerald-300 leading-relaxed">
            <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{sentMessage}</span>
          </div>
          <p className="text-[11px] text-muted-foreground">
            El enlace caduca en 30 minutos. Restablecer la contraseña cerrará todas tus sesiones
            activas, pero <strong>mantendrá protegido tu 2FA</strong>.
          </p>
          <div className="flex justify-end">
            <button
              type="button"
              onClick={() => onOpenChange(false)}
              className="px-4 py-2 rounded-xl bg-primary text-primary-foreground text-sm font-semibold"
            >
              Cerrar
            </button>
          </div>
        </div>
      ) : (
        <form onSubmit={handleSubmit} className="space-y-4">
          {error && (
            <div className="p-3 rounded-xl bg-destructive/10 border border-destructive/20 text-xs text-destructive font-medium">
              {error}
            </div>
          )}
          <div>
            <label
              htmlFor="forgot-password-email"
              className="block text-xs font-medium text-muted-foreground mb-1.5"
            >
              Correo electrónico de tu cuenta
            </label>
            <div className="relative">
              <Mail className="w-4 h-4 text-muted-foreground absolute left-3.5 top-1/2 -translate-y-1/2" />
              <input
                id="forgot-password-email"
                data-autofocus="true"
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="tu@correo.com"
                className="w-full rounded-xl border bg-background pl-10 pr-3.5 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-primary"
              />
            </div>
          </div>

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => onOpenChange(false)}
              className="px-4 py-2 rounded-xl border text-sm font-medium hover:bg-accent"
            >
              Cancelar
            </button>
            <button
              type="submit"
              disabled={submitting || !email.trim()}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-primary text-primary-foreground text-sm font-semibold disabled:opacity-50"
            >
              {submitting && <Loader2 className="w-4 h-4 animate-spin" />}
              Enviar enlace
            </button>
          </div>
        </form>
      )}
    </Dialog>
  );
};
