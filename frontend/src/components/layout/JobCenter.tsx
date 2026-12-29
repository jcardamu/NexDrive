import React, { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import * as Popover from '@radix-ui/react-popover';
import {
  Activity,
  Bell,
  CheckCircle2,
  ExternalLink,
  FolderOpen,
  History,
  Loader2,
  XCircle,
  Ban,
} from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/api/client';
import { formatBytes, formatRelativeDate } from '@/lib/format';
import {
  getJobFolderUrl,
  getJobOutputNodeId,
  getJobTypeLabel,
  parseJobResult,
} from '@/lib/jobHelpers';
import { useJobStore } from '@/stores/jobStore';
import type { DriveNode, JobResultJson } from '@/types/api';

export function showJobCompletedToast(params: {
  jobId: string;
  type: string;
  result: JobResultJson;
  outputNodeId: string | null;
  onOpenNode: (node: DriveNode) => void;
  onNavigateFolder: (url: string) => void;
}) {
  const { jobId, type, result, outputNodeId, onOpenNode, onNavigateFolder } = params;
  const label = getJobTypeLabel(type);
  const outputName =
    typeof result.output_name === 'string' ? result.output_name : undefined;
  const savings =
    typeof result.savings_percent === 'number'
      ? ` (-${result.savings_percent.toFixed(1)}%)`
      : '';
  const folderUrl = getJobFolderUrl(result);
  const toastId = `job-done-${jobId}`;

  const doneWord = /ción|sión|Conversión|Compresión|Extracción|Protección|Marca|Numeración|Optimización/i.test(label)
    ? 'completada'
    : 'completado';
  toast.success(`${label} ${doneWord}${savings}`, {
    id: toastId,
    duration: 8000,
    description: (
      <div className="space-y-2 pt-0.5">
        {outputName && (
          <p className="text-xs opacity-90 truncate max-w-[260px]">{outputName}</p>
        )}
        {(outputNodeId || folderUrl) && (
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            {outputNodeId && (
              <button
                type="button"
                onClick={async () => {
                  try {
                    const node = await api.getNode(outputNodeId);
                    onOpenNode(node);
                    toast.dismiss(toastId);
                  } catch (err) {
                    toast.error(
                      err instanceof Error ? err.message : 'No se pudo abrir el archivo'
                    );
                  }
                }}
                className="px-2.5 py-1 rounded-md bg-emerald-700 text-white hover:bg-emerald-800 text-[11px] font-semibold transition-colors"
              >
                Abrir archivo
              </button>
            )}
            {folderUrl && (
              <button
                type="button"
                onClick={() => {
                  onNavigateFolder(folderUrl);
                  toast.dismiss(toastId);
                }}
                className="px-2.5 py-1 rounded-md border border-emerald-700/30 bg-background/80 hover:bg-background text-[11px] font-medium transition-colors"
              >
                Ir a la carpeta
              </button>
            )}
          </div>
        )}
      </div>
    ),
  });
}

export const JobCenter: React.FC = () => {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { jobs, unreadCount, markRead, setPreviewNode } = useJobStore();
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<'active' | 'history'>('active');
  const [cancellingIds, setCancellingIds] = useState<Set<string>>(new Set());

  const activeJobs = useMemo(
    () => jobs.filter((j) => j.status === 'queued' || j.status === 'running'),
    [jobs]
  );
  const historyJobs = useMemo(
    () => jobs.filter((j) => j.status !== 'queued' && j.status !== 'running'),
    [jobs]
  );

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (nextOpen) {
      markRead();
      if (activeJobs.length === 0 && historyJobs.length > 0) {
        setTab('history');
      } else if (activeJobs.length > 0) {
        setTab('active');
      }
    }
  };

  const handleCancelJob = async (jobId: string) => {
    setCancellingIds((prev) => new Set(prev).add(jobId));
    try {
      await api.cancelJob(jobId);
      toast.info('Cancelando trabajo...');
      void queryClient.invalidateQueries({ queryKey: ['jobs'] });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudo cancelar');
    } finally {
      setCancellingIds((prev) => {
        const next = new Set(prev);
        next.delete(jobId);
        return next;
      });
    }
  };

  const handleOpenOutputFile = async (nodeId: string) => {
    try {
      const node = await api.getNode(nodeId);
      setOpen(false);
      setPreviewNode(node);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudo abrir el archivo');
    }
  };

  const activeCount = activeJobs.length;

  return (
    <Popover.Root open={open} onOpenChange={handleOpenChange}>
      <Popover.Trigger asChild>
        <button
          type="button"
          title="Centro de trabajos y notificaciones"
          aria-label="Centro de trabajos"
          className="relative inline-flex items-center gap-1.5 px-2.5 py-2 rounded-xl hover:bg-accent text-muted-foreground hover:text-foreground transition-colors"
        >
          {activeCount > 0 ? (
            <Loader2 className="w-4 h-4 text-primary animate-spin" />
          ) : (
            <Bell className="w-4 h-4" />
          )}
          {activeCount > 0 && (
            <span className="inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded-full bg-primary text-primary-foreground text-[10px] font-bold tabular-nums animate-pulse">
              {activeCount}
            </span>
          )}
          {activeCount === 0 && unreadCount > 0 && (
            <span className="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-primary" />
          )}
        </button>
      </Popover.Trigger>

      <Popover.Portal>
        <Popover.Content
          sideOffset={8}
          align="end"
          className="z-50 w-[360px] max-w-[calc(100vw-1rem)] rounded-2xl border bg-popover text-popover-foreground shadow-2xl overflow-hidden"
        >
          {/* Header */}
          <div className="px-4 py-3 border-b bg-muted/30 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Activity className="w-4 h-4 text-primary" />
              <span className="text-xs font-semibold">Centro de trabajos</span>
            </div>
            <span className="text-[11px] text-muted-foreground">
              {activeCount > 0 ? `${activeCount} activo${activeCount > 1 ? 's' : ''}` : `${jobs.length} totales`}
            </span>
          </div>

          {/* Tabs */}
          <div className="grid grid-cols-2 border-b text-xs font-medium bg-card">
            <button
              type="button"
              onClick={() => setTab('active')}
              className={`py-2 flex items-center justify-center gap-1.5 border-b-2 transition-colors ${
                tab === 'active'
                  ? 'border-primary text-primary'
                  : 'border-transparent text-muted-foreground hover:text-foreground'
              }`}
            >
              <Loader2 className={`w-3.5 h-3.5 ${activeCount > 0 ? 'animate-spin' : ''}`} />
              Activos ({activeCount})
            </button>
            <button
              type="button"
              onClick={() => setTab('history')}
              className={`py-2 flex items-center justify-center gap-1.5 border-b-2 transition-colors ${
                tab === 'history'
                  ? 'border-primary text-primary'
                  : 'border-transparent text-muted-foreground hover:text-foreground'
              }`}
            >
              <History className="w-3.5 h-3.5" />
              Historial ({historyJobs.length})
            </button>
          </div>

          {/* Body */}
          <div className="max-h-80 overflow-y-auto divide-y">
            {tab === 'active' ? (
              activeJobs.length === 0 ? (
                <div className="py-10 px-4 text-center text-xs text-muted-foreground space-y-1">
                  <p className="font-medium text-foreground">Sin trabajos en curso</p>
                  <p>Las conversiones, compresiones y tareas de PDF aparecerán aquí.</p>
                </div>
              ) : (
                activeJobs.map((job) => {
                  const pct = Math.max(0, Math.min(100, job.progress ?? 0));
                  const isCancelling = cancellingIds.has(job.id);
                  return (
                    <div key={job.id} className="p-3.5 space-y-2 text-xs">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p className="font-semibold truncate">{getJobTypeLabel(job.type)}</p>
                          <p className="text-[11px] text-muted-foreground">
                            {job.status === 'queued' ? 'En cola' : 'Procesando'} ·{' '}
                            {formatRelativeDate(job.created_at)}
                          </p>
                        </div>
                        <span className="text-xs font-bold text-primary tabular-nums shrink-0">
                          {pct}%
                        </span>
                      </div>

                      <div className="h-2 w-full rounded-full bg-muted overflow-hidden">
                        <div
                          className="h-full bg-primary rounded-full transition-all duration-300"
                          style={{ width: `${Math.max(4, pct)}%` }}
                        />
                      </div>

                      <div className="flex justify-end">
                        <button
                          type="button"
                          disabled={isCancelling}
                          onClick={() => void handleCancelJob(job.id)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border text-[11px] font-medium text-destructive hover:bg-destructive/10 disabled:opacity-50"
                        >
                          {isCancelling ? (
                            <Loader2 className="w-3 h-3 animate-spin" />
                          ) : (
                            <Ban className="w-3 h-3" />
                          )}
                          Cancelar
                        </button>
                      </div>
                    </div>
                  );
                })
              )
            ) : historyJobs.length === 0 ? (
              <div className="py-10 px-4 text-center text-xs text-muted-foreground">
                Aún no hay trabajos recientes en el historial.
              </div>
            ) : (
              historyJobs.map((job) => {
                const result = parseJobResult(job.result_json);
                const outputNodeId = getJobOutputNodeId(job);
                const folderUrl = getJobFolderUrl(result);
                const outputName =
                  typeof result.output_name === 'string' ? result.output_name : undefined;
                const savings =
                  typeof result.savings_percent === 'number'
                    ? result.savings_percent
                    : undefined;
                const originalSize =
                  typeof result.original_size === 'number'
                    ? result.original_size
                    : undefined;
                const outputSize =
                  typeof result.output_size === 'number' ? result.output_size : undefined;

                return (
                  <div key={job.id} className="p-3.5 space-y-1.5 text-xs">
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        {job.status === 'completed' ? (
                          <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0" />
                        ) : job.status === 'failed' ? (
                          <XCircle className="w-4 h-4 text-destructive shrink-0" />
                        ) : (
                          <Ban className="w-4 h-4 text-muted-foreground shrink-0" />
                        )}
                        <div className="min-w-0">
                          <p className="font-semibold truncate">{getJobTypeLabel(job.type)}</p>
                          {outputName && (
                            <p className="text-[11px] text-muted-foreground truncate">
                              {outputName}
                            </p>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        {savings !== undefined && (
                          <span className="px-1.5 py-0.5 rounded-md bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 font-semibold text-[10px]">
                            -{savings.toFixed(1)}%
                          </span>
                        )}
                        <span className="text-[10px] text-muted-foreground">
                          {formatRelativeDate(job.updated_at)}
                        </span>
                      </div>
                    </div>

                    {originalSize !== undefined && outputSize !== undefined && (
                      <p className="text-[11px] text-muted-foreground pl-6">
                        {formatBytes(originalSize)} → {formatBytes(outputSize)}
                      </p>
                    )}

                    {job.error && (
                      <p className="text-[11px] text-destructive pl-6 line-clamp-2">
                        {job.error}
                      </p>
                    )}

                    {job.status === 'completed' && (outputNodeId || folderUrl) && (
                      <div className="flex items-center gap-2 pl-6 pt-1">
                        {outputNodeId && (
                          <button
                            type="button"
                            onClick={() => void handleOpenOutputFile(outputNodeId)}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded-md border bg-background hover:bg-accent text-[11px] font-medium"
                          >
                            <ExternalLink className="w-3 h-3" /> Abrir archivo
                          </button>
                        )}
                        {folderUrl && (
                          <button
                            type="button"
                            onClick={() => {
                              setOpen(false);
                              navigate(folderUrl);
                            }}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded-md border bg-background hover:bg-accent text-[11px] font-medium"
                          >
                            <FolderOpen className="w-3 h-3" /> Ir a la carpeta
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
};
