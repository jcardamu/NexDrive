import React, { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Clock,
  Download,
  Loader2,
  Lock,
  LogOut,
  ShieldCheck,
  Unlock,
} from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/api/client';
import { downloadAuthenticatedFile } from '@/lib/authenticatedMedia';
import { AppShell } from '@/components/layout/AppShell';
import { FileTypeIcon } from '@/components/ui/FileIcon';
import { formatBytes, formatRelativeDate } from '@/lib/format';
import type { DriveNode } from '@/types/api';

function formatCountdown(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export const VaultPage: React.FC = () => {
  const queryClient = useQueryClient();
  const [vaultToken, setVaultToken] = useState<string | null>(null);
  const [expiresAtMs, setExpiresAtMs] = useState<number | null>(null);
  const [remainingSecs, setRemainingSecs] = useState(0);

  const [pin, setPin] = useState('');
  const [confirmPin, setConfirmPin] = useState('');
  const [autoLockMinutes, setAutoLockMinutes] = useState(10);
  const [submitting, setSubmitting] = useState(false);

  const statusQuery = useQuery({
    queryKey: ['vault-status', vaultToken ?? ''],
    queryFn: () => api.getVaultStatus(vaultToken ?? undefined),
  });

  const nodesQuery = useQuery({
    queryKey: ['vault-nodes', vaultToken ?? ''],
    queryFn: () => api.listVaultNodes(vaultToken!, { limit: 200 }),
    enabled: Boolean(vaultToken),
  });

  // Auto-lock countdown timer
  useEffect(() => {
    if (!vaultToken || !expiresAtMs) {
      setRemainingSecs(0);
      return;
    }
    const tick = () => {
      const left = Math.max(0, Math.floor((expiresAtMs - Date.now()) / 1000));
      setRemainingSecs(left);
      if (left <= 0) {
        setVaultToken(null);
        setExpiresAtMs(null);
        toast.info('Caja Fuerte bloqueada automáticamente por seguridad.');
        void queryClient.invalidateQueries({ queryKey: ['vault-status'] });
      }
    };
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [vaultToken, expiresAtMs, queryClient]);

  const handleSetup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (pin.length < 4) {
      toast.error('El PIN debe tener al menos 4 dígitos.');
      return;
    }
    if (pin !== confirmPin) {
      toast.error('Los PIN no coinciden.');
      return;
    }
    setSubmitting(true);
    try {
      const res = await api.setupVault({ pin, auto_lock_minutes: autoLockMinutes });
      queryClient.setQueryData(['vault-status'], res);
      queryClient.setQueryData(['vault-status', vaultToken ?? ''], res);
      await queryClient.invalidateQueries({ queryKey: ['vault-status'] });
      toast.success('Caja Fuerte configurada correctamente');
      setPin('');
      setConfirmPin('');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error al configurar la Caja Fuerte');
    } finally {
      setSubmitting(false);
    }
  };

  const handleUnlock = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pin) return;
    setSubmitting(true);
    try {
      const res = await api.unlockVault({ pin });
      setVaultToken(res.vault_token);
      setExpiresAtMs(Date.now() + res.expires_in * 1000);
      setPin('');
      toast.success('Caja Fuerte desbloqueada');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'PIN incorrecto');
    } finally {
      setSubmitting(false);
    }
  };

  const handleLock = async () => {
    try {
      await api.lockVault(vaultToken ?? undefined);
    } catch {
      // clear local state anyway
    }
    setVaultToken(null);
    setExpiresAtMs(null);
    toast.info('Caja Fuerte bloqueada');
    void queryClient.invalidateQueries({ queryKey: ['vault-status'] });
  };

  const handleRemoveFromVault = async (node: DriveNode) => {
    if (!vaultToken) return;
    try {
      await api.toggleNodeVault(node.id, { is_vault: false }, vaultToken);
      toast.success(`"${node.name}" sacado de la Caja Fuerte`);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['vault-nodes'] }),
        queryClient.invalidateQueries({ queryKey: ['vault-status'] }),
        queryClient.invalidateQueries({ queryKey: ['nodes'] }),
      ]);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudo mover fuera de la Caja Fuerte');
    }
  };

  const status = statusQuery.data;
  const vaultItems = nodesQuery.data?.items ?? [];

  return (
    <AppShell>
      {() => (
        <div className="flex-1 overflow-y-auto p-4 sm:p-6 max-w-5xl w-full mx-auto space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h1 className="text-xl font-bold flex items-center gap-2">
                <ShieldCheck className="w-5 h-5 text-primary" />
                Caja Fuerte personal
              </h1>
              <p className="text-xs text-muted-foreground mt-0.5">
                Espacio protegido con PIN y autobloqueo para tus archivos más confidenciales.
              </p>
            </div>
            {vaultToken && (
              <div className="flex items-center gap-2">
                <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-amber-500/15 text-amber-600 dark:text-amber-400 text-xs font-semibold tabular-nums">
                  <Clock className="w-3.5 h-3.5" />
                  Bloqueo en {formatCountdown(remainingSecs)}
                </span>
                <button
                  type="button"
                  onClick={() => void handleLock()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-medium hover:bg-accent"
                >
                  <Lock className="w-3.5 h-3.5" /> Bloquear ahora
                </button>
              </div>
            )}
          </div>

          {statusQuery.isLoading ? (
            <div className="py-20 flex items-center justify-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="w-5 h-5 animate-spin text-primary" /> Comprobando estado...
            </div>
          ) : !status?.configured ? (
            <form
              onSubmit={handleSetup}
              className="max-w-md mx-auto rounded-3xl border bg-card p-7 space-y-4 shadow-xl"
            >
              <div className="text-center space-y-2">
                <div className="w-12 h-12 rounded-2xl bg-primary/15 text-primary flex items-center justify-center mx-auto">
                  <Lock className="w-6 h-6" />
                </div>
                <h2 className="text-base font-bold">Configura tu PIN de Caja Fuerte</h2>
                <p className="text-xs text-muted-foreground">
                  Crea un PIN numérico para ocultar y proteger archivos sensibles.
                </p>
              </div>

              <div className="space-y-3 text-xs">
                <div className="space-y-1">
                  <label className="font-medium">PIN (mín. 4 dígitos)</label>
                  <input
                    type="password"
                    inputMode="numeric"
                    required
                    minLength={4}
                    maxLength={12}
                    value={pin}
                    onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))}
                    className="w-full rounded-xl border bg-background px-3.5 py-2.5 text-center tracking-widest text-base"
                  />
                </div>
                <div className="space-y-1">
                  <label className="font-medium">Confirmar PIN</label>
                  <input
                    type="password"
                    inputMode="numeric"
                    required
                    minLength={4}
                    maxLength={12}
                    value={confirmPin}
                    onChange={(e) => setConfirmPin(e.target.value.replace(/\D/g, ''))}
                    className="w-full rounded-xl border bg-background px-3.5 py-2.5 text-center tracking-widest text-base"
                  />
                </div>
                <div className="space-y-1">
                  <label className="font-medium">Autobloqueo (minutos)</label>
                  <select
                    value={autoLockMinutes}
                    onChange={(e) => setAutoLockMinutes(Number(e.target.value))}
                    className="w-full rounded-xl border bg-background px-3 py-2"
                  >
                    <option value={5}>5 minutos</option>
                    <option value={10}>10 minutos</option>
                    <option value={15}>15 minutos</option>
                    <option value={30}>30 minutos</option>
                  </select>
                </div>
              </div>

              <button
                type="submit"
                disabled={submitting}
                className="w-full py-2.5 rounded-xl bg-primary text-primary-foreground text-sm font-semibold flex items-center justify-center gap-2 disabled:opacity-50"
              >
                {submitting && <Loader2 className="w-4 h-4 animate-spin" />}
                Activar Caja Fuerte
              </button>
            </form>
          ) : !vaultToken ? (
            <form
              onSubmit={handleUnlock}
              className="max-w-sm mx-auto rounded-3xl border bg-card p-7 space-y-4 shadow-xl"
            >
              <div className="text-center space-y-2">
                <div className="w-12 h-12 rounded-2xl bg-amber-500/15 text-amber-500 flex items-center justify-center mx-auto">
                  <Lock className="w-6 h-6" />
                </div>
                <h2 className="text-base font-bold">Caja Fuerte bloqueada</h2>
                <p className="text-xs text-muted-foreground">
                  {status.item_count} elemento(s) protegidos. Introduce tu PIN para desbloquear.
                </p>
              </div>
              <input
                type="password"
                inputMode="numeric"
                required
                autoFocus
                value={pin}
                onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))}
                placeholder="••••"
                className="w-full rounded-xl border bg-background px-3.5 py-2.5 text-center tracking-[0.5em] text-lg"
              />
              <button
                type="submit"
                disabled={submitting}
                className="w-full py-2.5 rounded-xl bg-primary text-primary-foreground text-sm font-semibold flex items-center justify-center gap-2 disabled:opacity-50"
              >
                {submitting ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Unlock className="w-4 h-4" />
                )}
                Desbloquear
              </button>
            </form>
          ) : (
            <div className="rounded-2xl border bg-card overflow-hidden">
              {nodesQuery.isLoading ? (
                <div className="p-12 flex items-center justify-center gap-2 text-xs text-muted-foreground">
                  <Loader2 className="w-4 h-4 animate-spin" /> Cargando archivos protegidos...
                </div>
              ) : vaultItems.length === 0 ? (
                <div className="p-12 text-center text-xs text-muted-foreground space-y-2">
                  <ShieldCheck className="w-8 h-8 mx-auto opacity-40" />
                  <p>Tu Caja Fuerte está vacía.</p>
                  <p>Haz clic derecho en cualquier archivo de tu unidad → &ldquo;Mover a Caja Fuerte&rdquo;.</p>
                </div>
              ) : (
                <div className="divide-y">
                  {vaultItems.map((node) => (
                    <div
                      key={node.id}
                      className="px-4 py-3 flex items-center justify-between gap-3 text-xs hover:bg-accent/40"
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <FileTypeIcon node={node} />
                        <div className="min-w-0">
                          <p className="font-medium truncate">{node.name}</p>
                          <p className="text-[11px] text-muted-foreground">
                            {node.is_folder ? 'Carpeta' : formatBytes(node.size_bytes)} ·{' '}
                            {formatRelativeDate(node.updated_at)}
                          </p>
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        {!node.is_folder && (
                          <button
                            type="button"
                            onClick={() =>
                              void downloadAuthenticatedFile(
                                api.getNodeDownloadUrl(node.id, false),
                                node.name,
                                node.mime_type
                              )
                            }
                            className="p-1.5 rounded-lg border hover:bg-accent"
                            title="Descargar"
                          >
                            <Download className="w-3.5 h-3.5" />
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => void handleRemoveFromVault(node)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border hover:bg-accent font-medium"
                        >
                          <LogOut className="w-3.5 h-3.5" /> Sacar
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </AppShell>
  );
};
