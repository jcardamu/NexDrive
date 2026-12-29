import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Check,
  Copy,
  Eye,
  EyeOff,
  Globe,
  Link2,
  Loader2,
  Lock,
  Plus,
  Trash2,
  UploadCloud,
  UserPlus,
  Users,
} from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/api/client';
import { formatDateTime } from '@/lib/format';
import { getApiBaseUrl } from '@/lib/platform';
import { useAuthStore } from '@/stores/authStore';
import { Dialog } from '@/components/ui/Dialog';
import { ToggleSwitch } from '@/components/ui/ToggleSwitch';
import type { DriveNode, PublicLink, UserSummary } from '@/types/api';

function isLocalhostUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    const host = u.hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    return true;
  }
}

function extractOrigin(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.origin;
  } catch {
    return null;
  }
}

export function resolvePublicShareUrl(
  link: Pick<PublicLink, 'token' | 'url'>,
  nodeName?: string | null,
  systemPublicUrl?: string | null,
  apiBaseUrl?: string | null,
  windowOrigin?: string | null
): string {
  const cleanName = (nodeName ?? '').trim();
  const suffix = cleanName ? `/${encodeURIComponent(cleanName)}` : '';

  if (link.url && !isLocalhostUrl(link.url)) {
    try {
      const parsed = new URL(link.url);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        const expectedBasePath = `/s/${link.token}`;
        const normalizedPath = parsed.pathname.replace(/\/+$/, '');
        if (cleanName && normalizedPath === expectedBasePath) {
          return `${parsed.origin}${expectedBasePath}${suffix}`;
        }
        return link.url;
      }
    } catch {
      // fall through
    }
  }

  const sysOrigin = extractOrigin(systemPublicUrl);
  const apiOrigin = extractOrigin(apiBaseUrl);
  const winOrigin = extractOrigin(windowOrigin);

  const chosenOrigin =
    (sysOrigin && !isLocalhostUrl(sysOrigin) ? sysOrigin : null) ??
    (apiOrigin && !isLocalhostUrl(apiOrigin) ? apiOrigin : null) ??
    (winOrigin && !isLocalhostUrl(winOrigin) ? winOrigin : null) ??
    sysOrigin ??
    apiOrigin ??
    winOrigin ??
    '';

  return `${chosenOrigin}/s/${link.token}${suffix}`;
}

async function copyTextWithFallback(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below (common on Android WebView / non-HTTPS LAN)
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

interface ShareModalProps {
  node: DriveNode | null;
  onOpenChange: (open: boolean) => void;
}

export const ShareModal: React.FC<ShareModalProps> = ({ node, onOpenChange }) => {
  const queryClient = useQueryClient();
  const systemStatus = useAuthStore((s) => s.systemStatus);
  const [userSearch, setUserSearch] = useState('');
  const [newUserPerm, setNewUserPerm] = useState<'viewer' | 'editor'>('viewer');
  const [busyId, setBusyId] = useState<string | null>(null);

  // Public link creation state
  const [linkPerm, setLinkPerm] = useState<'viewer' | 'upload'>('viewer');
  const [linkPassword, setLinkPassword] = useState('');
  const [showLinkPassword, setShowLinkPassword] = useState(false);
  const [linkExpiry, setLinkExpiry] = useState('');
  const [allowDownload, setAllowDownload] = useState(true);
  const [maxDownloads, setMaxDownloads] = useState('');
  const [watermarkText, setWatermarkText] = useState('');
  const [notifyOnAccess, setNotifyOnAccess] = useState(false);
  const [creatingLink, setCreatingLink] = useState(false);
  const [copiedToken, setCopiedToken] = useState<string | null>(null);

  const open = Boolean(node);

  const sharesQuery = useQuery({
    queryKey: ['node-shares', node?.id],
    queryFn: () => api.listNodeShares(node!.id),
    enabled: open,
  });

  const linksQuery = useQuery({
    queryKey: ['node-public-links', node?.id],
    queryFn: () => api.listNodePublicLinks(node!.id),
    enabled: open,
  });

  const usersQuery = useQuery({
    queryKey: ['users-search', userSearch],
    queryFn: () => api.searchUsers(userSearch.trim(), 8),
    enabled: open && userSearch.trim().length >= 2,
  });

  const buildShareUrl = (link: PublicLink) =>
    resolvePublicShareUrl(
      link,
      node?.name,
      systemStatus?.public_url,
      getApiBaseUrl(),
      typeof window !== 'undefined' ? window.location.origin : null
    );

  const handleAddUserShare = async (u: UserSummary) => {
    if (!node) return;
    setBusyId(u.id);
    try {
      await api.createNodeShare(node.id, {
        shared_with_user_id: u.id,
        permission: newUserPerm,
      });
      setUserSearch('');
      toast.success(`Compartido con ${u.name}`);
      await queryClient.invalidateQueries({ queryKey: ['node-shares', node.id] });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudo compartir');
    } finally {
      setBusyId(null);
    }
  };

  const handleUpdateSharePerm = async (shareId: string, permission: 'viewer' | 'editor') => {
    if (!node) return;
    try {
      await api.updateNodeShare(shareId, { permission });
      await queryClient.invalidateQueries({ queryKey: ['node-shares', node.id] });
      toast.success('Permiso actualizado');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error al actualizar permiso');
    }
  };

  const handleRemoveShare = async (shareId: string) => {
    if (!node) return;
    try {
      await api.deleteNodeShare(shareId);
      await queryClient.invalidateQueries({ queryKey: ['node-shares', node.id] });
      toast.success('Acceso revocado');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error al revocar acceso');
    }
  };

  const handleCreatePublicLink = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!node) return;
    setCreatingLink(true);
    try {
      const expiresAt = linkExpiry ? new Date(linkExpiry).toISOString() : null;
      const parsedMax = maxDownloads.trim() ? Number.parseInt(maxDownloads.trim(), 10) : null;
      await api.createNodePublicLink(node.id, {
        permission: node.is_folder ? linkPerm : 'viewer',
        password: linkPassword.trim() ? linkPassword.trim() : null,
        expires_at: expiresAt,
        allow_download: allowDownload,
        max_downloads: parsedMax && Number.isFinite(parsedMax) && parsedMax > 0 ? parsedMax : null,
        watermark_text: watermarkText.trim() ? watermarkText.trim() : null,
        notify_on_access: notifyOnAccess,
      });
      setLinkPassword('');
      setLinkExpiry('');
      setAllowDownload(true);
      setMaxDownloads('');
      setWatermarkText('');
      setNotifyOnAccess(false);
      toast.success('Enlace público creado');
      await queryClient.invalidateQueries({ queryKey: ['node-public-links', node.id] });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error al crear enlace');
    } finally {
      setCreatingLink(false);
    }
  };

  const handleDeletePublicLink = async (linkId: string) => {
    if (!node) return;
    try {
      await api.deletePublicLink(linkId);
      await queryClient.invalidateQueries({ queryKey: ['node-public-links', node.id] });
      toast.success('Enlace eliminado');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error al eliminar enlace');
    }
  };

  const copyLink = async (link: PublicLink) => {
    const ok = await copyTextWithFallback(buildShareUrl(link));
    if (ok) {
      setCopiedToken(link.token);
      toast.success('Enlace copiado al portapapeles');
      setTimeout(() => setCopiedToken(null), 1800);
    } else {
      toast.error('No se pudo copiar el enlace. Cópialo manualmente.');
    }
  };

  const existingSharedIds = new Set(
    (sharesQuery.data?.items ?? []).map((s) => s.shared_with_user_id)
  );
  const candidateUsers = (usersQuery.data?.items ?? []).filter(
    (u) => !existingSharedIds.has(u.id)
  );

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Compartir "${node?.name ?? ''}"`}
      description="Gestiona el acceso de usuarios internos y enlaces públicos."
      maxWidthClass="w-full max-w-[calc(100vw-1rem)] sm:max-w-2xl max-h-[90dvh] overflow-y-auto"
    >
      <div className="space-y-6">
        {/* Internal user sharing */}
        <section className="space-y-3">
          <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
            <Users className="w-3.5 h-3.5" /> Personas con acceso
          </h4>

          <div className="flex flex-col sm:flex-row gap-2">
            <div className="relative flex-1">
              <input
                type="text"
                value={userSearch}
                onChange={(e) => setUserSearch(e.target.value)}
                placeholder="Buscar usuario por nombre o email..."
                className="w-full rounded-xl border bg-background px-3.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary"
              />
              {userSearch.trim().length >= 1 && (
                <div className="absolute left-0 right-0 top-full mt-1 z-20 rounded-xl border bg-popover shadow-xl max-h-48 overflow-y-auto divide-y">
                  {usersQuery.isLoading ? (
                    <div className="p-3 text-xs text-muted-foreground flex items-center gap-2">
                      <Loader2 className="w-3.5 h-3.5 animate-spin" /> Buscando...
                    </div>
                  ) : candidateUsers.length === 0 ? (
                    <div className="p-3 text-xs text-muted-foreground">
                      Sin resultados disponibles
                    </div>
                  ) : (
                    candidateUsers.map((u) => (
                      <button
                        key={u.id}
                        type="button"
                        disabled={busyId === u.id}
                        onClick={() => handleAddUserShare(u)}
                        className="w-full flex items-center justify-between px-3 py-2 text-left hover:bg-accent text-xs"
                      >
                        <div className="min-w-0">
                          <p className="font-medium truncate">{u.name}</p>
                          <p className="text-muted-foreground truncate">{u.email}</p>
                        </div>
                        <UserPlus className="w-4 h-4 text-primary shrink-0" />
                      </button>
                    ))
                  )}
                </div>
              )}
            </div>
            <select
              value={newUserPerm}
              onChange={(e) => setNewUserPerm(e.target.value as 'viewer' | 'editor')}
              className="rounded-xl border bg-background px-3 py-2 text-xs font-medium"
            >
              <option value="viewer">Lector</option>
              <option value="editor">Editor</option>
            </select>
          </div>

          <div className="rounded-xl border divide-y bg-muted/20">
            {sharesQuery.isLoading ? (
              <div className="p-4 text-xs text-muted-foreground">Cargando permisos...</div>
            ) : (sharesQuery.data?.items ?? []).length === 0 ? (
              <div className="p-4 text-xs text-muted-foreground">
                Aún no se ha compartido con usuarios internos.
              </div>
            ) : (
              sharesQuery.data!.items.map((share) => (
                <div
                  key={share.id}
                  className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-xs"
                >
                  <div className="min-w-0">
                    <p className="font-medium truncate">
                      {share.shared_with_user?.name ?? share.shared_with_user_id}
                    </p>
                    <p className="text-muted-foreground truncate">
                      {share.shared_with_user?.email}
                    </p>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <select
                      value={share.permission}
                      onChange={(e) =>
                        handleUpdateSharePerm(
                          share.id,
                          e.target.value as 'viewer' | 'editor'
                        )
                      }
                      className="rounded-lg border bg-background px-2 py-1 text-xs"
                    >
                      <option value="viewer">Lector</option>
                      <option value="editor">Editor</option>
                    </select>
                    <button
                      type="button"
                      onClick={() => handleRemoveShare(share.id)}
                      className="p-1.5 rounded-lg text-muted-foreground hover:text-destructive hover:bg-accent"
                      title="Revocar acceso"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </section>

        {/* Public links */}
        <section className="space-y-3 border-t pt-4">
          <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
            <Globe className="w-3.5 h-3.5" /> Enlaces públicos
          </h4>

          <form
            onSubmit={handleCreatePublicLink}
            className="space-y-3 p-3.5 rounded-xl border bg-muted/30"
          >
            <div className="flex flex-wrap gap-2">
              <select
                value={node?.is_folder ? linkPerm : 'viewer'}
                onChange={(e) => setLinkPerm(e.target.value as 'viewer' | 'upload')}
                disabled={!node?.is_folder}
                className="flex-1 min-w-[140px] rounded-lg border bg-background px-2.5 py-2 text-xs font-medium"
              >
                <option value="viewer">Solo lectura</option>
                {node?.is_folder && (
                  <option value="upload">Buzón de subida (File Drop)</option>
                )}
              </select>
              <div className="relative flex-1 min-w-[190px]">
                <input
                  type={showLinkPassword ? 'text' : 'password'}
                  name="public_link_new_pw"
                  autoComplete="new-password"
                  data-1p-ignore="true"
                  data-lpignore="true"
                  value={linkPassword}
                  onChange={(e) => setLinkPassword(e.target.value)}
                  placeholder="Contraseña (opcional)"
                  minLength={4}
                  className="w-full min-w-[180px] rounded-lg border bg-background px-2.5 py-2 pr-8 text-xs"
                />
                <button
                  type="button"
                  onClick={() => setShowLinkPassword((v) => !v)}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                  title={showLinkPassword ? 'Ocultar contraseña' : 'Mostrar contraseña'}
                >
                  {showLinkPassword ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                </button>
              </div>
              <input
                type="datetime-local"
                value={linkExpiry}
                onChange={(e) => setLinkExpiry(e.target.value)}
                title="Fecha de expiración (opcional)"
                className="flex-1 min-w-[175px] rounded-lg border bg-background px-2.5 py-2 text-xs"
              />
            </div>

            {/* Advanced share security controls */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-1">
              <div className="space-y-1">
                <label className="text-[11px] text-muted-foreground">
                  Marca de agua (opcional)
                </label>
                <input
                  type="text"
                  value={watermarkText}
                  onChange={(e) => setWatermarkText(e.target.value)}
                  placeholder="Ej: Confidencial · Cliente ACME"
                  className="w-full rounded-lg border bg-background px-2.5 py-1.5 text-xs"
                />
              </div>
              <div className="space-y-1">
                <label className="text-[11px] text-muted-foreground">
                  Límite de descargas (opcional)
                </label>
                <input
                  type="number"
                  min={1}
                  value={maxDownloads}
                  onChange={(e) => setMaxDownloads(e.target.value)}
                  placeholder="Sin límite"
                  className="w-full rounded-lg border bg-background px-2.5 py-1.5 text-xs"
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <div className="flex flex-wrap items-center gap-4 text-xs">
                <div className="inline-flex items-center gap-2">
                  <ToggleSwitch
                    id="share-no-download"
                    size="sm"
                    checked={!allowDownload}
                    onCheckedChange={(checked) => setAllowDownload(!checked)}
                  />
                  <label htmlFor="share-no-download" className="cursor-pointer select-none">
                    Solo lectura sin descarga
                  </label>
                </div>
                <div className="inline-flex items-center gap-2">
                  <ToggleSwitch
                    id="share-notify-on-access"
                    size="sm"
                    checked={notifyOnAccess}
                    onCheckedChange={setNotifyOnAccess}
                  />
                  <label htmlFor="share-notify-on-access" className="cursor-pointer select-none">
                    Notificarme al abrir
                  </label>
                </div>
              </div>
              <button
                type="submit"
                disabled={creatingLink}
                className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-lg bg-primary text-primary-foreground text-xs font-medium hover:opacity-95 disabled:opacity-50 shrink-0"
              >
                {creatingLink ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Plus className="w-3.5 h-3.5" />
                )}
                Crear enlace
              </button>
            </div>
          </form>

          <div className="rounded-xl border divide-y bg-muted/20">
            {linksQuery.isLoading ? (
              <div className="p-4 text-xs text-muted-foreground">Cargando enlaces...</div>
            ) : (linksQuery.data?.items ?? []).length === 0 ? (
              <div className="p-4 text-xs text-muted-foreground">
                No hay enlaces públicos activos para este elemento.
              </div>
            ) : (
              linksQuery.data!.items.map((link) => (
                <div
                  key={link.id}
                  className="px-3.5 py-3 text-xs space-y-2"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {link.permission === 'upload' ? (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-indigo-500/15 text-indigo-600 dark:text-indigo-400 font-medium">
                          <UploadCloud className="w-3 h-3" /> File Drop
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 font-medium">
                          <Link2 className="w-3 h-3" /> Lectura
                        </span>
                      )}
                      {link.has_password && (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-600 dark:text-amber-400 font-medium">
                          <Lock className="w-3 h-3" /> Protegido
                        </span>
                      )}
                      {link.allow_download === false && (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-rose-500/15 text-rose-600 dark:text-rose-400 font-medium">
                          Sin descarga
                        </span>
                      )}
                      {link.watermark_text && (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-sky-500/15 text-sky-600 dark:text-sky-400 font-medium">
                          Marca de agua
                        </span>
                      )}
                      {link.notify_on_access && (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-violet-500/15 text-violet-600 dark:text-violet-400 font-medium">
                          Notificar
                        </span>
                      )}
                      <span className="text-muted-foreground">
                        {link.download_count}
                        {link.max_downloads ? ` / ${link.max_downloads}` : ''} descargas
                      </span>
                      {link.expires_at && (
                        <span className="text-muted-foreground">
                          · Expira: {formatDateTime(link.expires_at)}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="flex items-center gap-2.5">
                    <div className="flex-1 min-w-0 rounded-lg border bg-background px-2.5 py-1.5 font-mono text-[11px] text-foreground select-all truncate">
                      {buildShareUrl(link)}
                    </div>
                    <button
                      type="button"
                      onClick={() => copyLink(link)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border bg-background hover:bg-accent font-medium shrink-0 whitespace-nowrap"
                    >
                      {copiedToken === link.token ? (
                        <Check className="w-3.5 h-3.5 text-emerald-500" />
                      ) : (
                        <Copy className="w-3.5 h-3.5" />
                      )}
                      {copiedToken === link.token ? 'Copiado' : 'Copiar'}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDeletePublicLink(link.id)}
                      className="p-1.5 rounded-lg text-muted-foreground hover:text-destructive hover:bg-accent shrink-0"
                      title="Revocar enlace"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </section>
      </div>
    </Dialog>
  );
};
