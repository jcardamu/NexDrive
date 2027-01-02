import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Copy,
  FileUp,
  RefreshCw,
  SkipForward,
} from 'lucide-react';
import { Dialog } from '@/components/ui/Dialog';
import { FileTypeIcon } from '@/components/ui/FileIcon';
import { cn, formatBytes, formatDateTime, formatRelativeDate } from '@/lib/format';
import {
  applyBulkUploadResolution,
  buildInitialUploadResolutions,
  summarizeUploadResolutions,
} from '@/lib/uploadPreflight';
import type { PendingUploadConflictBatch } from '@/stores/uploadStore';
import type {
  UploadConflictItem,
  UploadConflictResolutionAction,
} from '@/types/api';

export interface UploadConflictModalProps {
  open: boolean;
  batch: PendingUploadConflictBatch | null;
  onCancel: () => void;
  onConfirm: (resolutions: Record<string, UploadConflictResolutionAction>) => void;
}

function getActionLabel(action: UploadConflictResolutionAction): string {
  switch (action) {
    case 'replace_version':
      return 'Reemplazar (nueva versión)';
    case 'keep_both':
      return 'Conservar ambos';
    case 'skip':
      return 'Omitir';
  }
}

function formatDateTimeWithSeconds(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('es-ES', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function getNewerSide(conflict: UploadConflictItem): 'source' | 'target' | null {
  if (conflict.conflict_type !== 'file_vs_file') return null;
  if (conflict.is_identical_content) return null;
  if (!conflict.source_updated_at) return null;
  const sTime = Date.parse(conflict.source_updated_at);
  const tTime = Date.parse(conflict.target_meta.updated_at);
  if (Number.isNaN(sTime) || Number.isNaN(tTime)) return null;
  if (Math.abs(sTime - tTime) < 1000) return null;
  return sTime > tTime ? 'source' : 'target';
}

function hasNestedRelativePath(conflict: UploadConflictItem): boolean {
  const rel = conflict.relative_path?.trim();
  if (!rel) return false;
  return rel.includes('/') || rel !== conflict.filename;
}

export const UploadConflictModal: React.FC<UploadConflictModalProps> = ({
  open,
  batch,
  onCancel,
  onConfirm,
}) => {
  const conflicts = useMemo(() => batch?.conflicts ?? [], [batch]);
  const [resolutions, setResolutions] = useState<Record<string, UploadConflictResolutionAction>>({});

  useEffect(() => {
    if (!open || !batch) return;
    setResolutions(buildInitialUploadResolutions(batch.conflicts));
  }, [open, batch]);

  const counts = useMemo(() => {
    let identical = 0;
    let different = 0;
    let typeMismatch = 0;
    let hasFileConflict = false;
    let hasKeepBoth = false;
    for (const c of conflicts) {
      if (c.conflict_type === 'file_vs_file') {
        hasFileConflict = true;
        if (c.is_identical_content) identical += 1;
        else different += 1;
      } else {
        typeMismatch += 1;
      }
      if (c.allowed_actions.includes('keep_both')) {
        hasKeepBoth = true;
      }
    }
    return { identical, different, typeMismatch, hasFileConflict, hasKeepBoth };
  }, [conflicts]);

  const summaryText = useMemo(
    () => summarizeUploadResolutions(conflicts, resolutions, batch?.newFilesCount ?? 0),
    [conflicts, resolutions, batch?.newFilesCount]
  );

  if (!batch) {
    return null;
  }

  const totalConflicts = conflicts.length;
  const folderName = batch.targetFolderName || 'destino';
  const title =
    totalConflicts === 1
      ? `1 archivo ya existe en «${folderName}»`
      : `${totalConflicts} archivos ya existen en «${folderName}»`;

  const handleSetRowAction = (clientId: string, action: UploadConflictResolutionAction) => {
    setResolutions((prev) => ({ ...prev, [clientId]: action }));
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          onCancel();
        }
      }}
      title={title}
      maxWidthClass="max-w-3xl"
    >
      <div className="flex flex-col gap-3.5 min-h-0">
        {/* Operation badge & breakdown */}
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full border bg-muted text-foreground font-medium">
            <FileUp className="w-3.5 h-3.5 text-primary" />
            Subir
          </span>
          {counts.identical > 0 && (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25">
              <CheckCircle2 className="w-3 h-3" />
              {counts.identical} {counts.identical === 1 ? 'idéntico' : 'idénticos'}
            </span>
          )}
          {counts.different > 0 && (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/25">
              <AlertTriangle className="w-3 h-3" />
              {counts.different} {counts.different === 1 ? 'distinto' : 'distintos'}
            </span>
          )}
          {counts.typeMismatch > 0 && (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/25">
              <AlertTriangle className="w-3 h-3" />
              {counts.typeMismatch} {counts.typeMismatch === 1 ? 'tipo distinto' : 'tipos distintos'}
            </span>
          )}
          {batch.newFilesCount > 0 && (
            <span className="text-muted-foreground">
              · {batch.newFilesCount} {batch.newFilesCount === 1 ? 'archivo nuevo sin conflicto' : 'archivos nuevos sin conflicto'}
            </span>
          )}
        </div>

        {/* Quick Global Actions Bar */}
        {totalConflicts > 1 && (
          <div className="flex flex-wrap items-center gap-1.5 p-2.5 rounded-xl border bg-muted/40">
            <span className="text-[11px] font-medium text-muted-foreground mr-1">
              Acciones rápidas:
            </span>
            {counts.identical > 0 && counts.identical < totalConflicts && (
              <button
                type="button"
                onClick={() =>
                  setResolutions((prev) =>
                    applyBulkUploadResolution(conflicts, prev, 'skip_identical')
                  )
                }
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border bg-card hover:bg-accent text-foreground text-xs font-medium transition-colors"
              >
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                Omitir idénticos ({counts.identical})
              </button>
            )}
            {counts.hasFileConflict && (
              <button
                type="button"
                onClick={() =>
                  setResolutions((prev) =>
                    applyBulkUploadResolution(conflicts, prev, 'replace_files')
                  )
                }
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border bg-card hover:bg-accent text-foreground text-xs font-medium transition-colors"
              >
                <RefreshCw className="w-3.5 h-3.5 text-primary" />
                Reemplazar todos
              </button>
            )}
            {counts.hasKeepBoth && (
              <button
                type="button"
                onClick={() =>
                  setResolutions((prev) =>
                    applyBulkUploadResolution(conflicts, prev, 'keep_both')
                  )
                }
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border bg-card hover:bg-accent text-foreground text-xs font-medium transition-colors"
              >
                <Copy className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400" />
                Conservar todos
              </button>
            )}
            <button
              type="button"
              onClick={() =>
                setResolutions((prev) => applyBulkUploadResolution(conflicts, prev, 'skip'))
              }
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border bg-card hover:bg-accent text-foreground text-xs font-medium transition-colors"
            >
              <SkipForward className="w-3.5 h-3.5 text-muted-foreground" />
              Omitir todos
            </button>
          </div>
        )}

        {/* Scrollable Conflict List */}
        <div className="space-y-2.5 max-h-[48vh] overflow-y-auto pr-1">
          {conflicts.map((conflict) => {
            const selectedAction = resolutions[conflict.client_id] ?? 'skip';
            const newerSide = getNewerSide(conflict);
            const showRelPath = hasNestedRelativePath(conflict);
            const sourceFormatted = conflict.source_updated_at
              ? formatDateTime(conflict.source_updated_at)
              : '—';
            const targetFormatted = formatDateTime(conflict.target_meta.updated_at);
            const useSeconds = newerSide !== null && sourceFormatted === targetFormatted;
            const sourceTimestamp = useSeconds
              ? formatDateTimeWithSeconds(conflict.source_updated_at)
              : sourceFormatted;
            const targetTimestamp = useSeconds
              ? formatDateTimeWithSeconds(conflict.target_meta.updated_at)
              : targetFormatted;
            const showExactNames = conflict.filename !== conflict.target_meta.name;
            const isBlockedSegment = conflict.reason === 'path_segment_is_file';

            return (
              <div
                key={conflict.client_id}
                data-upload-conflict-id={conflict.client_id}
                className="rounded-xl border bg-card p-3 space-y-2.5"
              >
                {/* Row Header */}
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="flex items-start gap-2.5 min-w-0">
                    <div className="mt-0.5 shrink-0">
                      <FileTypeIcon
                        node={{
                          id: conflict.target_meta.id,
                          name: conflict.filename,
                          mime_type: conflict.target_meta.mime_type,
                          is_folder: false,
                          thumbnail_status: 'none',
                        }}
                      />
                    </div>
                    <div className="min-w-0">
                      <p
                        className="text-sm font-semibold text-foreground truncate"
                        title={conflict.filename}
                      >
                        {conflict.filename}
                      </p>
                      {showRelPath && (
                        <p
                          className="text-[11px] text-muted-foreground truncate"
                          title={conflict.relative_path}
                        >
                          {conflict.relative_path}
                        </p>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                    {conflict.is_identical_content && (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25">
                        <CheckCircle2 className="w-3 h-3" />
                        Contenido idéntico
                      </span>
                    )}
                    {conflict.conflict_type === 'file_vs_file' && !conflict.is_identical_content && (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/25">
                        <AlertTriangle className="w-3 h-3" />
                        Contenido distinto
                      </span>
                    )}
                    {conflict.conflict_type === 'type_mismatch' && (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/25">
                        <AlertTriangle className="w-3 h-3" />
                        {isBlockedSegment
                          ? `Ruta bloqueada por archivo «${conflict.blocking_segment || conflict.target_meta.name}»`
                          : 'Existe una carpeta con ese nombre'}
                      </span>
                    )}
                  </div>
                </div>

                {/* Side-by-side comparison */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
                  <div className="rounded-lg border bg-muted/40 p-2 space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-foreground">Archivo local (Entrante)</span>
                      {newerSide === 'source' && (
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-medium bg-sky-500/15 text-sky-700 dark:text-sky-300">
                          <Clock className="w-2.5 h-2.5" />
                          Más reciente
                        </span>
                      )}
                    </div>
                    {showExactNames && (
                      <p
                        className="font-mono text-[11px] text-foreground/85 truncate"
                        title={conflict.filename}
                      >
                        {conflict.filename}
                      </p>
                    )}
                    <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                      <span>{formatBytes(conflict.source_size_bytes)}</span>
                      <span
                        title={
                          conflict.source_updated_at
                            ? formatRelativeDate(conflict.source_updated_at)
                            : undefined
                        }
                      >
                        {sourceTimestamp}
                      </span>
                    </div>
                  </div>

                  <div className="rounded-lg border bg-muted/40 p-2 space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-foreground">En NexDrive (Existente)</span>
                      {newerSide === 'target' && (
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-medium bg-sky-500/15 text-sky-700 dark:text-sky-300">
                          <Clock className="w-2.5 h-2.5" />
                          Más reciente
                        </span>
                      )}
                    </div>
                    {showExactNames && (
                      <p
                        className="font-mono text-[11px] text-foreground/85 truncate"
                        title={conflict.target_meta.name}
                      >
                        {conflict.target_meta.name}
                      </p>
                    )}
                    <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                      <span>
                        {conflict.target_meta.is_folder
                          ? 'Carpeta'
                          : formatBytes(conflict.target_meta.size_bytes)}
                      </span>
                      <span title={formatRelativeDate(conflict.target_meta.updated_at)}>
                        {targetTimestamp}
                      </span>
                    </div>
                  </div>
                </div>

                {/* Per-row action selector */}
                <div
                  role="radiogroup"
                  aria-label={`Acción para ${conflict.filename}`}
                  className="flex flex-wrap gap-1.5"
                >
                  {conflict.allowed_actions.map((action) => {
                    const isSelected = selectedAction === action;
                    return (
                      <button
                        key={action}
                        type="button"
                        role="radio"
                        aria-checked={isSelected}
                        onClick={() => handleSetRowAction(conflict.client_id, action)}
                        className={cn(
                          'px-2.5 py-1.5 rounded-lg border text-xs font-medium transition-colors',
                          isSelected
                            ? 'bg-primary text-primary-foreground border-primary shadow-xs'
                            : 'bg-background text-foreground hover:bg-accent'
                        )}
                      >
                        {getActionLabel(action)}
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>

        {/* Footer */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-3 border-t">
          <p className="text-xs text-muted-foreground min-h-[1rem]">
            {summaryText || 'Revisa las opciones seleccionadas.'}
          </p>
          <div className="flex items-center justify-end gap-2 shrink-0">
            <button
              type="button"
              onClick={onCancel}
              className="px-4 py-2 rounded-xl border text-sm font-medium hover:bg-accent transition-colors"
            >
              Cancelar
            </button>
            <button
              type="button"
              onClick={() => onConfirm(resolutions)}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-primary text-primary-foreground text-sm font-medium hover:opacity-95 transition-opacity"
            >
              Confirmar subida
            </button>
          </div>
        </div>
      </div>
    </Dialog>
  );
};
