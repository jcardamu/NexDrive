import React, { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  Files,
  HardDrive,
  Loader2,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/api/client';
import { AppShell } from '@/components/layout/AppShell';
import { formatBytes, formatRelativeDate } from '@/lib/format';
import { useAuthStore } from '@/stores/authStore';
import type { DuplicateGroup, StorageAnalyticsResponse } from '@/types/api';

type ExtendedStorageAnalytics = StorageAnalyticsResponse & {
  active_files_bytes?: number;
  versions_bytes?: number;
  vault_bytes?: number;
};

function formatParentPath(path?: string | null): string {
  if (!path) return '';
  return path.replace(/^My Drive(?=\/|$)/, 'Mi Unidad');
}

const CATEGORY_META: Record<string, { label: string; color: string }> = {
  image: { label: 'Imágenes', color: 'bg-rose-500' },
  images: { label: 'Imágenes', color: 'bg-rose-500' },
  video: { label: 'Vídeos', color: 'bg-purple-500' },
  videos: { label: 'Vídeos', color: 'bg-purple-500' },
  audio: { label: 'Audio', color: 'bg-emerald-500' },
  document: { label: 'Documentos', color: 'bg-blue-500' },
  documents: { label: 'Documentos', color: 'bg-blue-500' },
  pdf: { label: 'PDFs', color: 'bg-red-500' },
  pdfs: { label: 'PDFs', color: 'bg-red-500' },
  archive: { label: 'Comprimidos', color: 'bg-orange-500' },
  archives: { label: 'Comprimidos', color: 'bg-orange-500' },
  code: { label: 'Código y texto', color: 'bg-sky-500' },
  other: { label: 'Otros', color: 'bg-slate-400' },
  others: { label: 'Otros', color: 'bg-slate-400' },
};

export const StorageAnalyzerPage: React.FC = () => {
  const queryClient = useQueryClient();
  const user = useAuthStore((s) => s.user);
  const hasReconciledRef = useRef(false);
  const [cleaningHash, setCleaningHash] = useState<string | null>(null);

  const analyticsQuery = useQuery({
    queryKey: ['storage-analytics'],
    queryFn: () => api.getStorageAnalytics(),
  });

  const handleTrashDuplicates = async (group: DuplicateGroup) => {
    // Keep the oldest (or first) node and trash the rest
    const sorted = [...group.nodes].sort(
      (a, b) => Date.parse(a.created_at) - Date.parse(b.created_at)
    );
    const toTrash = sorted.slice(1);
    if (toTrash.length === 0) return;

    const ok = window.confirm(
      `Se conservará "${sorted[0].name}" y se moverán ${toTrash.length} copia(s) duplicada(s) a la papelera. ¿Continuar?`
    );
    if (!ok) return;

    setCleaningHash(group.sha256);
    try {
      await api.batchNodes({
        action: 'trash',
        node_ids: toTrash.map((n) => n.id),
      });
      toast.success(`${toTrash.length} duplicado(s) movidos a la papelera`);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['storage-analytics'] }),
        queryClient.invalidateQueries({ queryKey: ['nodes'] }),
        queryClient.invalidateQueries({ queryKey: ['spaces'] }),
      ]);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error limpiando duplicados');
    } finally {
      setCleaningHash(null);
    }
  };

  const data = analyticsQuery.data as ExtendedStorageAnalytics | undefined;

  useEffect(() => {
    if (!data || !user || hasReconciledRef.current) return;
    if (user.storage_used_bytes !== data.total_used_bytes) {
      hasReconciledRef.current = true;
      void queryClient.invalidateQueries({ queryKey: ['auth', 'me'] });
      void queryClient.invalidateQueries({ queryKey: ['spaces'] });
    }
  }, [data, user, queryClient]);
  const categoryTotalBytes = data
    ? data.active_files_bytes ??
      data.categories.reduce((acc, c) => acc + c.total_bytes, 0)
    : 0;
  const categoryDenominator = Math.max(1, categoryTotalBytes);
  const quotaPct =
    data?.quota_bytes && data.quota_bytes > 0
      ? Math.min(100, Math.round((data.total_used_bytes / data.quota_bytes) * 100))
      : null;
  const breakdownChips = data
    ? [
        { label: 'Activos', bytes: data.active_files_bytes ?? 0 },
        { label: 'Versiones ant.', bytes: data.versions_bytes ?? 0 },
        { label: 'Papelera', bytes: data.trash_bytes ?? 0 },
        { label: 'Caja Fuerte', bytes: data.vault_bytes ?? 0 },
      ].filter((item) => item.bytes > 0)
    : [];

  return (
    <AppShell>
      {() => (
        <div className="flex-1 overflow-y-auto p-4 sm:p-6 max-w-6xl w-full mx-auto space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h1 className="text-xl font-bold flex items-center gap-2">
                <HardDrive className="w-5 h-5 text-primary" />
                Analizador de almacenamiento
              </h1>
              <p className="text-xs text-muted-foreground mt-0.5">
                Desglose visual por tipo de archivo y detector de duplicados exactos por SHA-256.
              </p>
            </div>
            <button
              type="button"
              onClick={() => void analyticsQuery.refetch()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-medium hover:bg-accent"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${analyticsQuery.isFetching ? 'animate-spin' : ''}`}
              />
              Actualizar
            </button>
          </div>

          {analyticsQuery.isLoading ? (
            <div className="py-20 flex items-center justify-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="w-5 h-5 animate-spin text-primary" /> Analizando almacenamiento...
            </div>
          ) : !data ? (
            <div className="p-8 rounded-2xl border bg-card text-center text-sm text-muted-foreground">
              No se pudo cargar el análisis de almacenamiento.
            </div>
          ) : (
            <>
              {/* Overview KPIs */}
              <div className="space-y-3">
                <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                  <div className="rounded-2xl border bg-card p-4 space-y-1">
                    <p className="text-xs text-muted-foreground">Espacio usado</p>
                    <p className="text-lg font-bold tabular-nums">
                      {formatBytes(data.total_used_bytes)}
                    </p>
                    {data.quota_bytes ? (
                      <p className="text-[11px] text-muted-foreground">
                        de {formatBytes(data.quota_bytes)} ({quotaPct}%)
                      </p>
                    ) : null}
                  </div>
                  <div className="rounded-2xl border bg-card p-4 space-y-1">
                    <p className="text-xs text-muted-foreground">Archivos / Carpetas</p>
                    <p className="text-lg font-bold tabular-nums">{data.file_count}</p>
                    <p className="text-[11px] text-muted-foreground">
                      {data.folder_count} carpetas
                    </p>
                  </div>
                  <div className="rounded-2xl border bg-card p-4 space-y-1">
                    <p className="text-xs text-muted-foreground">En papelera</p>
                    <p className="text-lg font-bold tabular-nums">
                      {formatBytes(data.trash_bytes)}
                    </p>
                  </div>
                  <div className="rounded-2xl border bg-card p-4 space-y-1">
                    <p className="text-xs text-muted-foreground">Espacio recuperable</p>
                    <p className="text-lg font-bold tabular-nums text-amber-600 dark:text-amber-400">
                      {formatBytes(data.duplicate_wasted_bytes)}
                    </p>
                    <p className="text-[11px] text-muted-foreground">
                      {data.duplicate_groups.length} grupo(s) duplicados
                    </p>
                  </div>
                </div>
                {breakdownChips.length > 0 && (
                  <div className="flex flex-wrap items-center gap-2 text-[11px]">
                    {breakdownChips.map((chip) => (
                      <span
                        key={chip.label}
                        className="inline-flex items-center gap-1.5 rounded-full border bg-card px-2.5 py-1 text-muted-foreground tabular-nums"
                      >
                        <span className="font-medium text-foreground">{chip.label}:</span>
                        {formatBytes(chip.bytes)}
                      </span>
                    ))}
                  </div>
                )}
              </div>

              {/* Stacked Category Bar & Cards */}
              <section className="rounded-2xl border bg-card p-5 space-y-4">
                <h2 className="text-sm font-semibold">Distribución por categoría</h2>
                <div className="h-4 w-full rounded-full bg-muted overflow-hidden flex">
                  {data.categories.map((cat) => {
                    const pct = (cat.total_bytes / categoryDenominator) * 100;
                    if (pct <= 0) return null;
                    const meta = CATEGORY_META[cat.category.toLowerCase()] ?? {
                      label: cat.category,
                      color: 'bg-slate-400',
                    };
                    return (
                      <div
                        key={cat.category}
                        className={`${meta.color} h-full transition-all`}
                        style={{ width: `${Math.max(pct, 1)}%` }}
                        title={`${meta.label}: ${formatBytes(cat.total_bytes)}`}
                      />
                    );
                  })}
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
                  {data.categories.map((cat) => {
                    const meta = CATEGORY_META[cat.category.toLowerCase()] ?? {
                      label: cat.category,
                      color: 'bg-slate-400',
                    };
                    return (
                      <div
                        key={cat.category}
                        className="rounded-xl border bg-muted/20 p-3 flex items-center gap-3"
                      >
                        <span className={`w-3 h-3 rounded-full shrink-0 ${meta.color}`} />
                        <div className="min-w-0">
                          <p className="text-xs font-semibold truncate">{meta.label}</p>
                          <p className="text-[11px] text-muted-foreground tabular-nums">
                            {formatBytes(cat.total_bytes)} · {cat.file_count} arch.
                          </p>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>

              {/* Duplicate Detector */}
              <section className="rounded-2xl border bg-card p-5 space-y-4">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold flex items-center gap-2">
                    <Files className="w-4 h-4 text-amber-500" />
                    Detector de duplicados (SHA-256)
                  </h2>
                </div>
                {data.duplicate_groups.length === 0 ? (
                  <p className="text-xs text-muted-foreground py-6 text-center">
                    No se encontraron archivos duplicados en tu unidad.
                  </p>
                ) : (
                  <div className="space-y-3">
                    {data.duplicate_groups.map((group) => (
                      <div
                        key={group.sha256}
                        className="rounded-xl border bg-muted/20 p-4 space-y-3"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="min-w-0">
                            <p className="text-xs font-semibold flex items-center gap-1.5">
                              <AlertTriangle className="w-3.5 h-3.5 text-amber-500 shrink-0" />
                              {group.count} copias · {formatBytes(group.file_size_bytes)} c/u ·
                              Desperdicio: {formatBytes(group.wasted_bytes)}
                            </p>
                            <p className="font-mono text-[10px] text-muted-foreground truncate mt-0.5">
                              SHA-256: {group.sha256}
                            </p>
                          </div>
                          <button
                            type="button"
                            disabled={cleaningHash === group.sha256}
                            onClick={() => void handleTrashDuplicates(group)}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-destructive text-destructive-foreground text-xs font-medium hover:opacity-90 disabled:opacity-50 shrink-0"
                          >
                            {cleaningHash === group.sha256 ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <Trash2 className="w-3.5 h-3.5" />
                            )}
                            Mover duplicados a papelera
                          </button>
                        </div>
                        <div className="divide-y rounded-lg border bg-background overflow-hidden">
                          {group.nodes.map((n, idx) => (
                            <div
                              key={n.id}
                              className="px-3 py-2 flex items-center justify-between gap-2 text-xs"
                            >
                              <div className="min-w-0">
                                <p className="font-medium truncate">
                                  {n.name}{' '}
                                  {idx === 0 && (
                                    <span className="ml-1 px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 text-[10px] font-semibold">
                                      Original
                                    </span>
                                  )}
                                </p>
                                <p className="text-[11px] text-muted-foreground truncate">
                                  {formatParentPath(n.parent_path) || 'Mi Unidad'}
                                </p>
                              </div>
                              <span className="text-[11px] text-muted-foreground shrink-0">
                                {formatRelativeDate(n.updated_at)}
                              </span>
                            </div>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              {/* Largest Files */}
              {data.largest_files.length > 0 && (
                <section className="rounded-2xl border bg-card p-5 space-y-3">
                  <h2 className="text-sm font-semibold">Archivos más pesados</h2>
                  <div className="rounded-xl border divide-y overflow-hidden">
                    {data.largest_files.slice(0, 10).map((f) => (
                      <div
                        key={f.id}
                        className="px-3.5 py-2.5 flex items-center justify-between gap-3 text-xs"
                      >
                        <div className="min-w-0">
                          <p className="font-medium truncate">{f.name}</p>
                          <p className="text-[11px] text-muted-foreground truncate">
                            {formatParentPath(f.parent_path) || 'Mi Unidad'}
                          </p>
                        </div>
                        <span className="font-semibold tabular-nums shrink-0">
                          {formatBytes(f.size_bytes)}
                        </span>
                      </div>
                    ))}
                  </div>
                </section>
              )}
            </>
          )}
        </div>
      )}
    </AppShell>
  );
};
