import React, { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Cloud, Loader2, UserPlus } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/api/client';
import { evaluatePasswordStrength } from '@/lib/passwordPolicy';
import { useAuthStore } from '@/stores/authStore';
import { PasswordStrengthMeter } from '@/components/security/PasswordStrengthMeter';

export const RegisterPage: React.FC = () => {
  const navigate = useNavigate();
  const { setAuth, setMfaSetup, systemStatus } = useAuthStore();

  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (systemStatus && !systemStatus.registration_open) {
    return (
      <div className="min-h-screen flex items-center justify-center p-4 bg-background">
        <div className="w-full max-w-md rounded-3xl border bg-card p-8 text-center space-y-4 shadow-xl">
          <h1 className="text-xl font-bold">Registro deshabilitado</h1>
          <p className="text-sm text-muted-foreground">
            El administrador ha cerrado el registro público en esta instancia.
          </p>
          <Link
            to="/login"
            className="inline-flex items-center justify-center px-4 py-2 rounded-xl bg-primary text-primary-foreground text-sm font-medium"
          >
            Volver al inicio de sesión
          </Link>
        </div>
      </div>
    );
  }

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
    setSubmitting(true);
    try {
      const res = await api.postRegister({
        name: name.trim(),
        email: email.trim(),
        password,
      });
      if ('mfa_setup_required' in res && res.mfa_setup_required && res.setup_token) {
        setMfaSetup(res);
        toast.info('Cuenta creada. Completa ahora la activación obligatoria de 2FA.');
        navigate('/setup-2fa', { replace: true });
        return;
      }
      if ('access_token' in res && res.user) {
        setAuth(res);
        toast.success('Cuenta creada correctamente');
        navigate('/drive', { replace: true });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo completar el registro');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center p-4 bg-gradient-to-br from-background via-background to-primary/5">
      <div className="w-full max-w-md rounded-3xl border bg-card text-card-foreground shadow-2xl p-8 space-y-6">
        <div className="flex flex-col items-center text-center space-y-2">
          <div className="w-12 h-12 rounded-2xl bg-gradient-to-br from-blue-600 to-sky-500 text-white flex items-center justify-center shadow-lg">
            <Cloud className="w-6 h-6" />
          </div>
          <h1 className="text-2xl font-bold tracking-tight">Crear cuenta</h1>
          <p className="text-sm text-muted-foreground">
            Regístrate en NexDrive para obtener tu espacio personal.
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
              placeholder="Tu nombre"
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
              placeholder="tu@correo.com"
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

          <button
            type="submit"
            disabled={submitting}
            className="w-full inline-flex items-center justify-center gap-2 py-2.5 px-4 rounded-xl bg-primary text-primary-foreground text-sm font-semibold shadow-md hover:opacity-95 disabled:opacity-50"
          >
            {submitting ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <UserPlus className="w-4 h-4" />
            )}
            Registrarse
          </button>
        </form>

        <p className="text-center text-xs text-muted-foreground">
          ¿Ya tienes cuenta?{' '}
          <Link to="/login" className="text-primary font-medium hover:underline">
            Iniciar sesión
          </Link>
        </p>
      </div>
    </div>
  );
};
