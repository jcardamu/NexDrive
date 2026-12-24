import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Check,
  Clock,
  Copy,
  Download,
  History,
  Info,
  Loader2,
  RotateCcw,
  Share2,
  ShieldCheck,
  Users,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/api/client';
import { downloadAuthenticatedFile } from '@/lib/authenticatedMedia';
import { formatBytes, formatDateTime, formatRelativeDate } from '@/lib/format';
import { NodeThumbnail } from '@/components/ui/FileIcon';
import type { DriveNode } from '@/types/api';

interface DetailsPanelProps {
  node: DriveNode | null;
  onClose: () => void;
  onOpenShare?: (node: DriveNode) => void;
  onPreview?: (node: DriveNode) => void;
}

export const DetailsPanel: React.FC<DetailsPanelProps> = ({
  node,
  onClose,
  onOpenShare,
  onPreview,
}) => {
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<'details' | 'versions'>('details');
  const [restoringVersionId, setRestoringVersionId] = useState<string | null>(null);
  const [copiedSha, setCopiedSha] = useState(false);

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
          <p>Selecciona un archivo o carpeta para inspeccionar sus propiedades e historial de versiones.</p>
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

  const copySha = async () => {
    if (!node.sha256) return;
    await navigator.clipboard.writeText(node.sha256);
    setCopiedSha(true);
    toast.success('SHA-256 copiado');
    setTimeout(() => setCopiedSha(false), 1800);
  };

  const versions = versionsQuery.data?.items ?? [];
  const shares = sharesQuery.data?.items ?? [];

  return (
    <>
      <div
        className="fixed inset-0 z-40 bg-black/45 backdrop-blur-[1px] md:hidden"
        onClick={onClose}
        aria-hidden="true"
      />
      <aside className="fixed inset-0 left-auto z-50 w-full max-w-[340px] md:static md:inset-auto md:z-auto md:w-80 xl:w-88 md:max-w-none border-l bg-card md:bg-card/80 backdrop-blur-sm shadow-2xl md:shadow-none flex flex-col h-full shrink-0">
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
      <div className="p-4 border-b">
        <div
          onClick={() => !node.is_folder && onPreview?.(node)}
          className={`h-36 rounded-xl overflow-hidden border bg-muted/30 flex items-center justify-center ${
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
      {!node.is_folder && (
        <div className="grid grid-cols-2 border-b text-xs font-medium">
          <button
            type="button"
            onClick={() => setTab('details')}
            className={`py-2.5 flex items-center justify-center gap-1.5 border-b-2 transition-colors ${
              tab === 'details'
                ? 'border-primary text-primary'
                : 'border-transparent text-muted-foreground hover:text-foreground'
            }`}
          >
            <Info className="w-3.5 h-3.5" /> Propiedades
          </button>
          <button
            type="button"
            onClick={() => setTab('versions')}
            className={`py-2.5 flex items-center justify-center gap-1.5 border-b-2 transition-colors ${
              tab === 'versions'
                ? 'border-primary text-primary'
                : 'border-transparent text-muted-foreground hover:text-foreground'
            }`}
          >
            <History className="w-3.5 h-3.5" /> Versiones ({versions.length || 1})
          </button>
        </div>
      )}

      <div className="flex-1 overflow-y-auto p-4 space-y-5 text-xs">
        {tab === 'details' || node.is_folder ? (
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
                        : 'Raíz';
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
                    <dd className="font-medium capitalize">{node.effective_permission}</dd>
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
                <Clock className="w-3.5 h-3.5" /> Actividad reciente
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
        ) : (
          /* Version History */
          <div className="space-y-3">
            <h4 className="font-semibold text-[11px] uppercase tracking-wider text-muted-foreground">
              Historial de versiones
            </h4>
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
                  return (
                    <div
                      key={v.id}
                      className={`p-3 rounded-xl border space-y-2 ${
                        isCurrent ? 'bg-primary/5 border-primary/30' : 'bg-muted/20'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold">
                          v{v.version_number}{' '}
                          {isCurrent && (
                            <span className="ml-1 text-[10px] px-1.5 py-0.5 rounded bg-primary text-primary-foreground">
                              Actual
                            </span>
                          )}
                        </span>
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
        )}
      </div>
      </aside>
    </>
  );
};
