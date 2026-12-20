import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { Cloud, Loader2, ShieldCheck } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/api/client';
import { completeAccountSwitch } from '@/components/auth/accountSwitch';
import { Mandatory2FASetup } from '@/components/auth/Mandatory2FASetup';
import { evaluatePasswordStrength } from '@/lib/passwordPolicy';
import { useAuthStore } from '@/stores/authStore';
import { PasswordStrengthMeter } from '@/components/security/PasswordStrengthMeter';
import type { Mandatory2FASetupResponse } from '@/types/api';

export const SetupPage: React.FC = () => {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { setMfaSetup, setSystemStatus, systemStatus } = useAuthStore();

  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mfaSetupRes, setMfaSetupRes] = useState<Mandatory2FASetupResponse | null>(null);

  const strength = evaluatePasswordStrength(password, {
    email: email.trim(),
    name: name.trim(),
    minLength: 12,
  });

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!strength.checks.isValid) {
      setError(
        'La contraseña debe tener al menos 12 caracteres, incluir 3 tipos de caracteres y no coincidir con tu correo o nombre.'
      );
      return;
    }
    if (password !== confirmPassword) {
      setError('Las contraseñas no coinciden');
      return;
    }
    setSubmitting(true);
    try {
      const res = await api.postSetup({
        name: name.trim(),
        email: email.trim(),
        password,
      });
      if (systemStatus) {
        setSystemStatus({ ...systemStatus, needs_setup: false });
      }

      if ('mfa_setup_required' in res && res.mfa_setup_required && res.setup_token) {
        setMfaSetup(res);
        setMfaSetupRes(res);
        toast.info('Administrador creado. Activa ahora la autenticación en dos pasos (2FA).');
        return;
      }

      if ('access_token' in res && res.user) {
        completeAccountSwitch(queryClient, res);
        toast.success('Administrador inicial creado correctamente');
        navigate('/drive', { replace: true });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Error al completar la configuración');
    } finally {
      setSubmitting(false);
    }
  };

  if (mfaSetupRes) {
    return (
      <Mandatory2FASetup
        standalone
        setupToken={mfaSetupRes.setup_token}
        userSummary={mfaSetupRes.user}
        expiresAtMs={Date.now() + (mfaSetupRes.expires_in || 600) * 1000}
        onComplete={(auth) => {
          setMfaSetupRes(null);
          completeAccountSwitch(queryClient, auth);
          toast.success('Administrador configurado con 2FA correctamente');
          navigate('/drive', { replace: true });
        }}
        onCancel={() => {
          setMfaSetupRes(null);
          navigate('/login', { replace: true });
        }}
      />
    );
  }

  return (
    <div className="min-h-screen flex items-center justify-center p-4 bg-gradient-to-br from-background via-background to-primary/5">
      <div className="w-full max-w-md rounded-3xl border bg-card text-card-foreground shadow-2xl p-8 space-y-6">
        <div className="flex flex-col items-center text-center space-y-2">
          <div className="w-14 h-14 rounded-2xl bg-gradient-to-br from-blue-600 to-sky-500 text-white flex items-center justify-center shadow-lg">
            <Cloud className="w-7 h-7" />
          </div>
          <h1 className="text-2xl font-bold tracking-tight">Bienvenido a NexDrive</h1>
          <p className="text-sm text-muted-foreground">
            Configura la cuenta de administrador principal para inicializar tu nube privada.
          </p>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          {error && (
            <div className="p-3 rounded-xl bg-destructive/10 border border-destructive/20 text-xs text-destructive font-medium">
              {error}
            </div>
          )}

          <div>
            <label className="block text-xs font-medium text-muted-foreground mb-1.5">
              Nombre completo
            </label>
            <input
              type="text"
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Administrador"
              className="w-full rounded-xl border bg-background px-3.5 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-primary"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-muted-foreground mb-1.5">
              Correo electrónico
            </label>
            <input
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="admin@ejemplo.com"
              className="w-full rounded-xl border bg-background px-3.5 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-primary"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-muted-foreground mb-1.5">
              Contraseña (mínimo 12 caracteres)
            </label>
            <input
              type="password"
              required
              minLength={12}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="••••••••••••"
              className="w-full rounded-xl border bg-background px-3.5 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-primary"
            />
            <PasswordStrengthMeter
              password={password}
              email={email}
              name={name}
              minLength={12}
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-muted-foreground mb-1.5">
              Confirmar contraseña
            </label>
            <input
              type="password"
              required
              minLength={12}
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              placeholder="••••••••••••"
              className="w-full rounded-xl border bg-background px-3.5 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-primary"
            />
          </div>

          <button
            type="submit"
            disabled={submitting}
            className="w-full inline-flex items-center justify-center gap-2 py-2.5 px-4 rounded-xl bg-primary text-primary-foreground text-sm font-semibold shadow-md hover:opacity-95 disabled:opacity-50"
          >
            {submitting ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <ShieldCheck className="w-4 h-4" />
            )}
            Inicializar NexDrive
          </button>
        </form>
      </div>
    </div>
  );
};
