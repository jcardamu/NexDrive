import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity,
  ArrowLeftRight,
  Check,
  Clock,
  Copy,
  Download,
  History,
  Info,
  Loader2,
  MessageSquare,
  RotateCcw,
  Send,
  Share2,
  ShieldCheck,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/api/client';
import { downloadAuthenticatedFile } from '@/lib/authenticatedMedia';
import { formatBytes, formatDateTime, formatRelativeDate } from '@/lib/format';
import { useAuthStore } from '@/stores/authStore';
import { NodeThumbnail } from '@/components/ui/FileIcon';
import { VersionDiffModal } from '@/components/modals/VersionDiffModal';
import type { DriveNode, NodeVersion } from '@/types/api';

interface DetailsPanelProps {
  node: DriveNode | null;
  onClose: () => void;
  onOpenShare?: (node: DriveNode) => void;
  onPreview?: (node: DriveNode) => void;
}

type PanelTab = 'details' | 'versions' | 'comments' | 'activity';

function translatePermission(permission?: string | null): string {
  switch ((permission || '').toLowerCase()) {
    case 'manager':
      return 'Propietario';
    case 'editor':
      return 'Editor';
    case 'viewer':
      return 'Lector';
    default:
      return permission || '';
  }
}

function renderCommentBody(body: string): React.ReactNode {
  const nodes: React.ReactNode[] = [];
  const regex = /@[A-Za-z0-9._-]+/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = regex.exec(body)) !== null) {
    const start = match.index;
    const prevChar = start > 0 ? body[start - 1] : '';
    if (/[A-Za-z0-9._-]/.test(prevChar)) {
      continue;
    }
    if (start > lastIndex) {
      nodes.push(
        <React.Fragment key={`t-${key++}`}>
          {body.slice(lastIndex, start)}
        </React.Fragment>
      );
    }
    nodes.push(
      <span
        key={`m-${key++}`}
        className="inline-block rounded bg-primary/15 px-1 text-primary font-medium"
      >
        {match[0]}
      </span>
    );
    lastIndex = start + match[0].length;
  }

  if (lastIndex < body.length) {
    nodes.push(
      <React.Fragment key={`t-${key++}`}>{body.slice(lastIndex)}</React.Fragment>
    );
  }

  return nodes.length > 0 ? nodes : body;
}

export const DetailsPanel: React.FC<DetailsPanelProps> = ({
  node,
  onClose,
  onOpenShare,
  onPreview,
}) => {
  const queryClient = useQueryClient();
  const currentUser = useAuthStore((s) => s.user);
  const [tab, setTab] = useState<PanelTab>('details');
  const [restoringVersionId, setRestoringVersionId] = useState<string | null>(null);
  const [copiedSha, setCopiedSha] = useState(false);

  // Version diff state
  const [diffPair, setDiffPair] = useState<{ left: NodeVersion; right: NodeVersion } | null>(null);
  const [selectedDiffIds, setSelectedDiffIds] = useState<string[]>([]);

  // Comments state
  const [commentBody, setCommentBody] = useState('');
  const [postingComment, setPostingComment] = useState(false);

  const nodeQuery = useQuery({
    queryKey: ['node', node?.id],
    queryFn: () => api.getNode(node!.id),
    enabled: Boolean(node),
  });

  const detailNode = nodeQuery.data ?? node;

  const canWrite =
    detailNode?.effective_permission === 'manager' ||
    detailNode?.effective_permission === 'editor';
  const canShare = canWrite;

  const versionsQuery = useQuery({
    queryKey: ['node-versions', node?.id],
    queryFn: () => api.listNodeVersions(node!.id),
    enabled: Boolean(node && !node.is_folder),
  });

  const sharesQuery = useQuery({
    queryKey: ['node-shares', node?.id],
    queryFn: () => api.listNodeShares(node!.id),
    enabled: Boolean(node && canShare),
    retry: false,
  });

  const commentsQuery = useQuery({
    queryKey: ['node-comments', node?.id],
    queryFn: () => api.listNodeComments(node!.id),
    enabled: Boolean(node && tab === 'comments'),
    retry: false,
  });

  const activityQuery = useQuery({
    queryKey: ['node-activity', node?.id],
    queryFn: () => api.listNodeActivity(node!.id, 50),
    enabled: Boolean(node && tab === 'activity'),
    retry: false,
  });

  if (!node || !detailNode) {
    return (
      <aside className="w-80 border-l bg-card/60 backdrop-blur-sm hidden lg:flex flex-col">
        <div className="flex items-center justify-between px-4 py-3 border-b">
          <span className="text-sm font-semibold flex items-center gap-2">
            <Info className="w-4 h-4 text-primary" /> Detalles
          </span>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded-lg hover:bg-accent text-muted-foreground"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="flex-1 flex flex-col items-center justify-center p-6 text-center text-xs text-muted-foreground space-y-2">
          <Info className="w-8 h-8 opacity-40" />
          <p>Selecciona un archivo o carpeta para inspeccionar sus propiedades, versiones, comentarios y actividad.</p>
        </div>
      </aside>
    );
  }

  const handleRestoreVersion = async (versionId: string, versionNumber: number) => {
    setRestoringVersionId(versionId);
    try {
      await api.restoreNodeVersion(node.id, versionId);
      toast.success(`Versión v${versionNumber} restaurada como actual`);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['node-versions', node.id] }),
        queryClient.invalidateQueries({ queryKey: ['nodes'] }),
        queryClient.invalidateQueries({ queryKey: ['node', node.id] }),
      ]);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudo restaurar la versión');
    } finally {
      setRestoringVersionId(null);
    }
  };

  const handlePostComment = async (e: React.FormEvent) => {
    e.preventDefault();
    const body = commentBody.trim();
    if (!body) return;
    setPostingComment(true);
    try {
      await api.createNodeComment(node.id, { body });
      setCommentBody('');
      await queryClient.invalidateQueries({ queryKey: ['node-comments', node.id] });
      toast.success('Comentario añadido');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudo publicar el comentario');
    } finally {
      setPostingComment(false);
    }
  };

  const handleDeleteComment = async (commentId: string) => {
    try {
      await api.deleteNodeComment(node.id, commentId);
      await queryClient.invalidateQueries({ queryKey: ['node-comments', node.id] });
      toast.success('Comentario eliminado');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudo eliminar el comentario');
    }
  };

  const toggleDiffSelection = (vId: string) => {
    setSelectedDiffIds((prev) => {
      if (prev.includes(vId)) return prev.filter((id) => id !== vId);
      if (prev.length >= 2) return [prev[1], vId];
      return [...prev, vId];
    });
  };

  const copySha = async () => {
    if (!node.sha256) return;
    await navigator.clipboard.writeText(node.sha256);
    setCopiedSha(true);
    toast.success('SHA-256 copiado');
    setTimeout(() => setCopiedSha(false), 1800);
  };

  const versions = versionsQuery.data?.items ?? [];
  const shares = sharesQuery.data?.items ?? [];
  const comments = commentsQuery.data?.items ?? [];
  const activities = activityQuery.data?.items ?? [];

  const handleCompareSelected = () => {
    if (selectedDiffIds.length !== 2) return;
    const found = selectedDiffIds
      .map((id) => versions.find((v) => v.id === id))
      .filter((v): v is NodeVersion => Boolean(v))
      .sort((a, b) => a.version_number - b.version_number);
    if (found.length === 2) {
      setDiffPair({ left: found[0], right: found[1] });
    }
  };

  return (
    <>
      <div
        className="fixed inset-0 z-40 bg-black/45 backdrop-blur-[1px] md:hidden"
        onClick={onClose}
        aria-hidden="true"
      />
      <aside className="fixed inset-0 left-auto z-50 w-full max-w-[360px] md:static md:inset-auto md:z-auto md:w-80 xl:w-96 md:max-w-none border-l bg-card md:bg-card/80 backdrop-blur-sm shadow-2xl md:shadow-none flex flex-col h-full shrink-0">
        <div className="flex items-center justify-between px-4 py-3 border-b gap-2">
          <span className="text-sm font-semibold truncate">{node.name}</span>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded-lg hover:bg-accent text-muted-foreground shrink-0"
            title="Cerrar panel de detalles"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Preview thumbnail */}
        <div className="p-3.5 border-b">
          <div
            onClick={() => !node.is_folder && onPreview?.(node)}
            className={`h-32 rounded-xl overflow-hidden border bg-muted/30 flex items-center justify-center ${
              !node.is_folder && onPreview ? 'cursor-pointer hover:opacity-90 transition-opacity' : ''
            }`}
          >
            <NodeThumbnail
              node={node}
              thumbnailUrl={api.getNodeThumbnailUrl(node.id, node.current_version_id ?? node.updated_at)}
            />
          </div>
        </div>

        {/* Tabs */}
        <div className="flex border-b text-[11px] font-medium overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          <button
            type="button"
            onClick={() => setTab('details')}
            className={`flex-1 min-w-[74px] py-2.5 flex flex-col items-center justify-center gap-0.5 border-b-2 transition-colors whitespace-nowrap ${
              tab === 'details'
                ? 'border-primary text-primary'
                : 'border-transparent text-muted-foreground hover:text-foreground'
            }`}
          >
            <Info className="w-3.5 h-3.5" />
            <span>Detalles</span>
          </button>
          {!node.is_folder && (
            <button
              type="button"
              onClick={() => setTab('versions')}
              className={`flex-1 min-w-[74px] py-2.5 flex flex-col items-center justify-center gap-0.5 border-b-2 transition-colors whitespace-nowrap ${
                tab === 'versions'
                  ? 'border-primary text-primary'
                  : 'border-transparent text-muted-foreground hover:text-foreground'
              }`}
            >
              <History className="w-3.5 h-3.5" />
              <span>Versiones ({versions.length || 1})</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => setTab('comments')}
            className={`flex-1 min-w-[74px] py-2.5 flex flex-col items-center justify-center gap-0.5 border-b-2 transition-colors whitespace-nowrap ${
              tab === 'comments'
                ? 'border-primary text-primary'
                : 'border-transparent text-muted-foreground hover:text-foreground'
            }`}
          >
            <MessageSquare className="w-3.5 h-3.5" />
            <span>Comentarios</span>
          </button>
          <button
            type="button"
            onClick={() => setTab('activity')}
            className={`flex-1 min-w-[74px] py-2.5 flex flex-col items-center justify-center gap-0.5 border-b-2 transition-colors whitespace-nowrap ${
              tab === 'activity'
                ? 'border-primary text-primary'
                : 'border-transparent text-muted-foreground hover:text-foreground'
            }`}
          >
            <Activity className="w-3.5 h-3.5" />
            <span>Actividad</span>
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-4 space-y-5 text-xs">
          {tab === 'details' ? (
            <>
              {/* Properties */}
              <div className="space-y-2.5">
                <h4 className="font-semibold text-[11px] uppercase tracking-wider text-muted-foreground">
                  Propiedades
                </h4>
                <dl className="space-y-2">
                  <div className="flex justify-between gap-3">
                    <dt className="text-muted-foreground">Tipo</dt>
                    <dd className="font-medium text-right break-all">
                      {node.is_folder ? 'Carpeta' : node.mime_type}
                    </dd>
                  </div>
                  {!node.is_folder && (
                    <div className="flex justify-between gap-3">
                      <dt className="text-muted-foreground">Tamaño</dt>
                      <dd className="font-medium">{formatBytes(node.size_bytes)}</dd>
                    </div>
                  )}
                  <div className="flex justify-between gap-3">
                    <dt className="text-muted-foreground">Ubicación</dt>
                    <dd className="font-medium text-right truncate max-w-[170px]">
                      {(() => {
                        const parentCrumbs = (detailNode.breadcrumbs ?? []).filter(
                          (b) => b.id !== detailNode.id
                        );
                        return parentCrumbs.length > 0
                          ? parentCrumbs.map((b) => b.name).join(' / ')
                          : detailNode.parent_path || 'Raíz';
                      })()}
                    </dd>
                  </div>
                  <div className="flex justify-between gap-3">
                    <dt className="text-muted-foreground">Modificado</dt>
                    <dd className="font-medium text-right">{formatDateTime(node.updated_at)}</dd>
                  </div>
                  <div className="flex justify-between gap-3">
                    <dt className="text-muted-foreground">Creado</dt>
                    <dd className="font-medium text-right">{formatDateTime(node.created_at)}</dd>
                  </div>
                  {node.effective_permission && (
                    <div className="flex justify-between gap-3">
                      <dt className="text-muted-foreground">Tu permiso</dt>
                      <dd className="font-medium">
                        {translatePermission(node.effective_permission)}
                      </dd>
                    </div>
                  )}
                </dl>

                {node.sha256 && (
                  <div className="pt-2 border-t space-y-1">
                    <div className="flex items-center justify-between">
                      <span className="text-muted-foreground inline-flex items-center gap-1">
                        <ShieldCheck className="w-3.5 h-3.5" /> SHA-256
                      </span>
                      <button
                        type="button"
                        onClick={copySha}
                        className="inline-flex items-center gap-1 text-primary hover:underline"
                      >
                        {copiedSha ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                        {copiedSha ? 'Copiado' : 'Copiar'}
                      </button>
                    </div>
                    <p className="font-mono text-[10px] break-all text-muted-foreground bg-muted/50 p-2 rounded-lg">
                      {node.sha256}
                    </p>
                  </div>
                )}
              </div>

              {/* Access */}
              <div className="space-y-2.5 border-t pt-4">
                <div className="flex items-center justify-between">
                  <h4 className="font-semibold text-[11px] uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
                    <Users className="w-3.5 h-3.5" /> Personas con acceso
                  </h4>
                  {canShare && onOpenShare && (
                    <button
                      type="button"
                      onClick={() => onOpenShare(node)}
                      className="inline-flex items-center gap-1 text-primary hover:underline font-medium"
                    >
                      <Share2 className="w-3 h-3" /> Gestionar
                    </button>
                  )}
                </div>
                {sharesQuery.isLoading ? (
                  <p className="text-muted-foreground">Cargando accesos...</p>
                ) : shares.length === 0 ? (
                  <p className="text-muted-foreground">
                    Acceso restringido al propietario y miembros del espacio.
                  </p>
                ) : (
                  <ul className="space-y-2">
                    {shares.map((s) => (
                      <li key={s.id} className="flex items-center justify-between gap-2">
                        <div className="min-w-0">
                          <p className="font-medium truncate">
                            {s.shared_with_user?.name ?? s.shared_with_user_id}
                          </p>
                          <p className="text-[11px] text-muted-foreground truncate">
                            {s.shared_with_user?.email}
                          </p>
                        </div>
                        <span className="px-2 py-0.5 rounded-md bg-muted text-[11px] capitalize shrink-0">
                          {s.permission}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              {/* Recent Activity summary */}
              <div className="space-y-2 border-t pt-4">
                <h4 className="font-semibold text-[11px] uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
                  <Clock className="w-3.5 h-3.5" /> Resumen
                </h4>
                <div className="space-y-1.5 text-muted-foreground">
                  <p>• Última modificación: {formatRelativeDate(node.updated_at)}</p>
                  <p>• Creación del elemento: {formatRelativeDate(node.created_at)}</p>
                  {node.trashed_at && (
                    <p className="text-destructive">
                      • Enviado a papelera: {formatRelativeDate(node.trashed_at)}
                    </p>
                  )}
                </div>
              </div>
            </>
          ) : tab === 'versions' && !node.is_folder ? (
            /* Version History + Diff */
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h4 className="font-semibold text-[11px] uppercase tracking-wider text-muted-foreground">
                  Historial de versiones
                </h4>
                {versions.length >= 2 && (
                  <button
                    type="button"
                    disabled={selectedDiffIds.length !== 2}
                    onClick={handleCompareSelected}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-primary text-primary-foreground text-[11px] font-medium disabled:opacity-40"
                  >
                    <ArrowLeftRight className="w-3 h-3" />
                    Comparar ({selectedDiffIds.length}/2)
                  </button>
                )}
              </div>

              {versionsQuery.isLoading ? (
                <div className="flex items-center gap-2 text-muted-foreground py-4">
                  <Loader2 className="w-4 h-4 animate-spin" /> Cargando versiones...
                </div>
              ) : versions.length === 0 ? (
                <p className="text-muted-foreground">No hay versiones registradas.</p>
              ) : (
                <div className="space-y-2">
                  {versions.map((v) => {
                    const isCurrent = v.id === node.current_version_id;
                    const isDiffChecked = selectedDiffIds.includes(v.id);
                    return (
                      <div
                        key={v.id}
                        className={`p-3 rounded-xl border space-y-2 ${
                          isCurrent ? 'bg-primary/5 border-primary/30' : 'bg-muted/20'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <label className="inline-flex items-center gap-2 font-semibold cursor-pointer">
                            {versions.length >= 2 && (
                              <input
                                type="checkbox"
                                checked={isDiffChecked}
                                onChange={() => toggleDiffSelection(v.id)}
                                className="rounded border"
                                title="Seleccionar para comparar"
                              />
                            )}
                            <span>
                              v{v.version_number}{' '}
                              {isCurrent && (
                                <span className="ml-1 text-[10px] px-1.5 py-0.5 rounded bg-primary text-primary-foreground">
                                  Actual
                                </span>
                              )}
                            </span>
                          </label>
                          <span className="text-muted-foreground">
                            {formatBytes(v.size_bytes)}
                          </span>
                        </div>
                        <p className="text-[11px] text-muted-foreground">
                          {formatDateTime(v.created_at)}
                        </p>
                        <p className="font-mono text-[10px] text-muted-foreground truncate">
                          {v.sha256}
                        </p>
                        <div className="flex items-center gap-2 pt-1">
                          <button
                            type="button"
                            onClick={() =>
                              void downloadAuthenticatedFile(
                                api.getNodeVersionDownloadUrl(node.id, v.id, false),
                                node.name
                              )
                            }
                            className="inline-flex items-center gap-1 px-2 py-1 rounded-md border bg-background hover:bg-accent font-medium"
                          >
                            <Download className="w-3 h-3" /> Descargar
                          </button>
                          {!isCurrent && canWrite && (
                            <button
                              type="button"
                              disabled={restoringVersionId === v.id}
                              onClick={() => handleRestoreVersion(v.id, v.version_number)}
                              className="inline-flex items-center gap-1 px-2 py-1 rounded-md border bg-background hover:bg-accent text-primary font-medium disabled:opacity-50"
                            >
                              {restoringVersionId === v.id ? (
                                <Loader2 className="w-3 h-3 animate-spin" />
                              ) : (
                                <RotateCcw className="w-3 h-3" />
                              )}
                              Restaurar
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          ) : tab === 'comments' ? (
            /* Comments Tab */
            <div className="space-y-4">
              <form onSubmit={handlePostComment} className="space-y-2">
                <textarea
                  rows={3}
                  value={commentBody}
                  onChange={(e) => setCommentBody(e.target.value)}
                  placeholder="Escribe un comentario… usa @email para mencionar"
                  className="w-full rounded-xl border bg-background px-3 py-2 text-xs resize-none focus:outline-none focus:ring-2 focus:ring-primary"
                />
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[10px] text-muted-foreground">
                    Menciones con @usuario
                  </span>
                  <button
                    type="submit"
                    disabled={postingComment || !commentBody.trim()}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-primary text-primary-foreground text-xs font-medium disabled:opacity-50"
                  >
                    {postingComment ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Send className="w-3.5 h-3.5" />
                    )}
                    Comentar
                  </button>
                </div>
              </form>

              {commentsQuery.isLoading ? (
                <div className="flex items-center gap-2 text-muted-foreground py-4">
                  <Loader2 className="w-4 h-4 animate-spin" /> Cargando comentarios...
                </div>
              ) : comments.length === 0 ? (
                <p className="text-center text-muted-foreground py-6">
                  Aún no hay comentarios en este elemento.
                </p>
              ) : (
                <div className="space-y-2.5">
                  {comments.map((c) => {
                    const isMine = currentUser?.id === c.user_id || currentUser?.role === 'admin';
                    return (
                      <div key={c.id} className="rounded-xl border bg-muted/20 p-3 space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-semibold truncate">
                            {c.user?.name ?? 'Usuario'}
                          </span>
                          <div className="flex items-center gap-1.5 shrink-0">
                            <span className="text-[10px] text-muted-foreground">
                              {formatRelativeDate(c.created_at)}
                            </span>
                            {isMine && (
                              <button
                                type="button"
                                onClick={() => void handleDeleteComment(c.id)}
                                className="p-1 rounded hover:bg-accent text-muted-foreground hover:text-destructive"
                                title="Eliminar comentario"
                              >
                                <Trash2 className="w-3 h-3" />
                              </button>
                            )}
                          </div>
                        </div>
                        <p className="text-foreground whitespace-pre-wrap break-words leading-relaxed">
                          {renderCommentBody(c.body)}
                        </p>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          ) : (
            /* Activity Timeline Tab */
            <div className="space-y-3">
              <h4 className="font-semibold text-[11px] uppercase tracking-wider text-muted-foreground">
                Línea de tiempo de actividad
              </h4>
              {activityQuery.isLoading ? (
                <div className="flex items-center gap-2 text-muted-foreground py-4">
                  <Loader2 className="w-4 h-4 animate-spin" /> Cargando actividad...
                </div>
              ) : activities.length === 0 ? (
                <p className="text-center text-muted-foreground py-6">
                  Sin eventos registrados recientemente.
                </p>
              ) : (
                <ol className="relative border-l border-border ml-2 space-y-4 pl-4">
                  {activities.map((act) => (
                    <li key={act.id} className="relative">
                      <span className="absolute -left-[21px] top-1 w-2.5 h-2.5 rounded-full bg-primary ring-2 ring-card" />
                      <p className="font-medium text-foreground leading-snug">
                        {act.description || act.event_type}
                      </p>
                      <p className="text-[11px] text-muted-foreground mt-0.5">
                        {act.actor_email ? `${act.actor_email} · ` : ''}
                        {formatDateTime(act.timestamp)}
                      </p>
                    </li>
                  ))}
                </ol>
              )}
            </div>
          )}
        </div>
      </aside>

      {diffPair && (
        <VersionDiffModal
          open={Boolean(diffPair)}
          onOpenChange={(o) => {
            if (!o) setDiffPair(null);
          }}
          node={node}
          leftVersion={diffPair.left}
          rightVersion={diffPair.right}
        />
      )}
    </>
  );
};
