import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Loader2, Lock, ShieldCheck, User as UserIcon } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/api/client';
import { evaluatePasswordStrength } from '@/lib/passwordPolicy';
import { useAuthStore } from '@/stores/authStore';
import { Dialog } from '@/components/ui/Dialog';
import { PasswordStrengthMeter } from '@/components/security/PasswordStrengthMeter';

interface ProfileModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export const ProfileModal: React.FC<ProfileModalProps> = ({ open, onOpenChange }) => {
  const navigate = useNavigate();
  const user = useAuthStore((s) => s.user);
  const setUser = useAuthStore((s) => s.setUser);

  const [name, setName] = useState('');
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (open && user) {
      setName(user.name);
      setCurrentPassword('');
      setNewPassword('');
    }
  }, [open, user]);

  const pwStrength = evaluatePasswordStrength(newPassword, {
    email: user?.email,
    name: name.trim() || user?.name,
    minLength: 12,
  });

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user) return;
    if (newPassword && !pwStrength.checks.isValid) {
      toast.error(
        'La nueva contraseña debe tener al menos 12 caracteres, 3 tipos de caracteres y no coincidir con tu correo o nombre.'
      );
      return;
    }
    setSaving(true);
    try {
      const payload: {
        name?: string;
        current_password?: string;
        new_password?: string;
      } = {};
      if (name.trim() && name.trim() !== user.name) {
        payload.name = name.trim();
      }
      if (newPassword) {
        payload.current_password = currentPassword;
        payload.new_password = newPassword;
      }
      if (Object.keys(payload).length === 0) {
        onOpenChange(false);
        return;
      }
      const updated = await api.patchMe(payload);
      setUser(updated);
      toast.success('Perfil actualizado');
      onOpenChange(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error al actualizar el perfil');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange} title="Mi perfil" maxWidthClass="max-w-md">
      <form onSubmit={handleSubmit} className="space-y-4">
        <div className="flex items-center justify-between gap-3 p-3 rounded-xl bg-muted/50 border">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-full bg-primary/15 text-primary flex items-center justify-center shrink-0">
              <UserIcon className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <p className="text-sm font-semibold truncate">{user?.email}</p>
              <p className="text-xs text-muted-foreground capitalize">Rol: {user?.role}</p>
            </div>
          </div>
          <span
            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium shrink-0 ${
              user?.totp_enabled
                ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                : 'bg-muted text-muted-foreground'
            }`}
          >
            <ShieldCheck className="w-3 h-3" />
            {user?.totp_enabled ? '2FA activo' : '2FA inactivo'}
          </span>
        </div>

        <div>
          <label className="block text-xs font-medium text-muted-foreground mb-1">
            Nombre completo
          </label>
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            required
            maxLength={120}
            className="w-full rounded-xl border bg-background px-3.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary"
          />
        </div>

        <div className="border-t pt-3 space-y-3">
          <p className="text-xs font-medium text-muted-foreground">
            Cambiar contraseña (opcional)
          </p>
          <input
            type="password"
            value={currentPassword}
            onChange={(e) => setCurrentPassword(e.target.value)}
            placeholder="Contraseña actual"
            className="w-full rounded-xl border bg-background px-3.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary"
          />
          <input
            type="password"
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
            placeholder="Nueva contraseña (mínimo 12 caracteres)"
            minLength={12}
            className="w-full rounded-xl border bg-background px-3.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary"
          />
          {newPassword.length > 0 && (
            <PasswordStrengthMeter
              password={newPassword}
              email={user?.email}
              name={name.trim() || user?.name}
              minLength={12}
            />
          )}
        </div>

        <div className="border-t pt-3 flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => {
              onOpenChange(false);
              navigate('/settings/security');
            }}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-primary hover:underline"
          >
            <Lock className="w-3.5 h-3.5" />
            Gestionar 2FA y sesiones activas
          </button>
        </div>

        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={() => onOpenChange(false)}
            className="px-4 py-2 rounded-xl border text-sm font-medium hover:bg-accent"
          >
            Cancelar
          </button>
          <button
            type="submit"
            disabled={saving}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-primary text-primary-foreground text-sm font-medium disabled:opacity-50"
          >
            {saving && <Loader2 className="w-4 h-4 animate-spin" />}
            Guardar cambios
          </button>
        </div>
      </form>
    </Dialog>
  );
};
