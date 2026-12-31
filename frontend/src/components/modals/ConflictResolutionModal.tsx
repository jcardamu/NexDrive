import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Copy,
  FolderInput,
  GitMerge,
  Loader2,
  RefreshCw,
  SkipForward,
} from 'lucide-react';
import { Dialog } from '@/components/ui/Dialog';
import { FileTypeIcon } from '@/components/ui/FileIcon';
import { cn, formatBytes, formatDateTime, formatRelativeDate } from '@/lib/format';
import {
  applyBulkResolution,
  buildInitialResolutions,
  getEffectiveConflictState,
  summarizePlannedResolutions,
} from '@/lib/transferFlow';
import type {
  TransferConflictItem,
  TransferPreflightResponse,
  TransferResolutionAction,
} from '@/types/api';

export interface ConflictResolutionModalProps {
  open: boolean;
  preflight: TransferPreflightResponse | null;
  submitting?: boolean;
  onCancel: () => void;
  onConfirm: (resolutions: Record<string, TransferResolutionAction>) => void | Promise<void>;
}

function getActionLabel(
  conflictType: TransferConflictItem['conflict_type'],
  action: TransferResolutionAction
): string {
  switch (action) {
    case 'replace_version':
      return 'Reemplazar (nueva versión)';
    case 'merge':
      return 'Combinar carpetas';
    case 'keep_both':
      return conflictType === 'folder_vs_folder' ? 'Conservar ambas' : 'Conservar ambos';
    case 'skip':
      return 'Omitir';
  }
}

function getNewerSide(
  conflict: TransferConflictItem
): 'source' | 'target' | null {
  if (conflict.conflict_type !== 'file_vs_file') return null;
  if (conflict.is_identical_content) return null;
  const sTime = Date.parse(conflict.source_meta.updated_at);
  const tTime = Date.parse(conflict.target_meta.updated_at);
  if (Number.isNaN(sTime) || Number.isNaN(tTime)) return null;
  if (Math.abs(sTime - tTime) < 1000) return null;
  return sTime > tTime ? 'source' : 'target';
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

function hasNestedRelativePath(conflict: TransferConflictItem): boolean {
  const rel = conflict.relative_path?.trim();
  if (!rel) return false;
  return rel.includes('/') || rel !== conflict.source_meta.name;
}

export const ConflictResolutionModal: React.FC<ConflictResolutionModalProps> = ({
  open,
  preflight,
  submitting = false,
  onCancel,
  onConfirm,
}) => {
  const conflicts = useMemo(() => preflight?.conflicts ?? [], [preflight]);

  const [resolutions, setResolutions] = useState<Record<string, TransferResolutionAction>>({});

  useEffect(() => {
    if (!open || !preflight) return;
    setResolutions(buildInitialResolutions(preflight.conflicts));
  }, [open, preflight]);

  const effectiveState = useMemo(
    () => getEffectiveConflictState(conflicts, resolutions),
    [conflicts, resolutions]
  );

  const summaryText = useMemo(
    () => summarizePlannedResolutions(conflicts, resolutions),
    [conflicts, resolutions]
  );

  const hasFileConflict = useMemo(
    () => conflicts.some((c) => c.conflict_type === 'file_vs_file'),
    [conflicts]
  );
  const hasFolderConflict = useMemo(
    () => conflicts.some((c) => c.conflict_type === 'folder_vs_folder'),
    [conflicts]
  );

  if (!preflight) {
    return null;
  }

  const folderName = preflight.target_folder_name || 'destino';
  const count = conflicts.length;
  const title =
    count === 1
      ? `1 conflicto de nombre en «${folderName}»`
      : `${count} conflictos de nombre en «${folderName}»`;
  const isMove = preflight.operation === 'move';

  const handleSetRowAction = (conflictId: string, action: TransferResolutionAction) => {
    setResolutions((prev) => ({ ...prev, [conflictId]: action }));
  };

  const handleConfirm = () => {
    void onConfirm(resolutions);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !submitting) {
          onCancel();
        }
      }}
      title={title}
      maxWidthClass="max-w-3xl"
      hideClose={submitting}
    >
      <div className="flex flex-col gap-4 min-h-0">
        {/* Operation Badge & Subtitle */}
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full border bg-muted text-foreground font-medium">
            {isMove ? (
              <FolderInput className="w-3.5 h-3.5 text-primary" />
            ) : (
              <Copy className="w-3.5 h-3.5 text-primary" />
            )}
            {isMove ? 'Mover' : 'Copiar'}
          </span>
          <span>
            Ya existen elementos con el mismo nombre en la carpeta de destino. Elige qué hacer con cada uno.
          </span>
        </div>

        {/* Quick Global Actions Bar */}
        {count > 1 && (
          <div className="flex flex-wrap items-center gap-1.5 p-2.5 rounded-xl border bg-muted/40">
            <span className="text-[11px] font-medium text-muted-foreground mr-1">
              Acciones rápidas:
            </span>
            {hasFileConflict && (
              <button
                type="button"
                disabled={submitting}
                onClick={() =>
                  setResolutions((prev) =>
                    applyBulkResolution(conflicts, prev, 'replace_files')
                  )
                }
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border bg-card hover:bg-accent text-foreground text-xs font-medium transition-colors disabled:opacity-50"
              >
                <RefreshCw className="w-3.5 h-3.5 text-primary" />
                Reemplazar todos
              </button>
            )}
            {hasFolderConflict && (
              <button
                type="button"
                disabled={submitting}
                onClick={() =>
                  setResolutions((prev) =>
                    applyBulkResolution(conflicts, prev, 'merge_folders')
                  )
                }
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border bg-card hover:bg-accent text-foreground text-xs font-medium transition-colors disabled:opacity-50"
              >
                <GitMerge className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400" />
                Combinar carpetas
              </button>
            )}
            <button
              type="button"
              disabled={submitting}
              onClick={() =>
                setResolutions((prev) =>
                  applyBulkResolution(conflicts, prev, 'keep_both')
                )
              }
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border bg-card hover:bg-accent text-foreground text-xs font-medium transition-colors disabled:opacity-50"
            >
              <Copy className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
              Conservar todos
            </button>
            <button
              type="button"
              disabled={submitting}
              onClick={() =>
                setResolutions((prev) => applyBulkResolution(conflicts, prev, 'skip'))
              }
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border bg-card hover:bg-accent text-foreground text-xs font-medium transition-colors disabled:opacity-50"
            >
              <SkipForward className="w-3.5 h-3.5 text-muted-foreground" />
              Omitir todos
            </button>
          </div>
        )}

        {/* Scrollable Conflict List */}
        <div className="space-y-3 max-h-[50vh] overflow-y-auto pr-1">
          {conflicts.map((conflict) => {
            const eff = effectiveState[conflict.conflict_id];
            const isSuppressed = Boolean(eff?.suppressed);
            const selectedAction = resolutions[conflict.conflict_id];
            const newerSide = getNewerSide(conflict);
            const showRelPath = hasNestedRelativePath(conflict);
            const sourceFormatted = formatDateTime(conflict.source_meta.updated_at);
            const targetFormatted = formatDateTime(conflict.target_meta.updated_at);
            const useSeconds = newerSide !== null && sourceFormatted === targetFormatted;
            const sourceTimestamp = useSeconds
              ? formatDateTimeWithSeconds(conflict.source_meta.updated_at)
              : sourceFormatted;
            const targetTimestamp = useSeconds
              ? formatDateTimeWithSeconds(conflict.target_meta.updated_at)
              : targetFormatted;
            const showExactNames = conflict.source_meta.name !== conflict.target_meta.name;

            return (
              <div
                key={conflict.conflict_id}
                data-conflict-id={conflict.conflict_id}
                data-suppressed={isSuppressed ? 'true' : 'false'}
                className={cn(
                  'rounded-xl border bg-card p-3.5 space-y-3 transition-opacity',
                  isSuppressed && 'opacity-50 bg-muted/30'
                )}
              >
                {/* Row Header */}
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="flex items-start gap-2.5 min-w-0">
                    <div className="mt-0.5 shrink-0">
                      <FileTypeIcon
                        node={{
                          id: conflict.source_meta.id,
                          name: conflict.source_meta.name,
                          mime_type: conflict.source_meta.mime_type,
                          is_folder: conflict.source_meta.is_folder,
                          thumbnail_status: 'none',
                        }}
                      />
                    </div>
                    <div className="min-w-0">
                      <p
                        className="text-sm font-semibold text-foreground truncate"
                        title={conflict.source_meta.name}
                      >
                        {conflict.source_meta.name}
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

                  {/* Badges */}
                  <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                    {conflict.is_identical_content && (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25">
                        <CheckCircle2 className="w-3 h-3" />
                        Contenido idéntico
                      </span>
                    )}
                    {conflict.conflict_type === 'type_mismatch' && (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/25">
                        <AlertTriangle className="w-3 h-3" />
                        Tipo distinto
                      </span>
                    )}
                  </div>
                </div>

                {/* Side-by-side comparison */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
                  <div className="rounded-lg border bg-muted/40 p-2.5 space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-foreground">Origen (Entrante)</span>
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
                        title={conflict.source_meta.name}
                      >
                        {conflict.source_meta.name}
                      </p>
                    )}
                    <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                      <span>
                        {conflict.source_meta.is_folder
                          ? 'Carpeta'
                          : formatBytes(conflict.source_meta.size_bytes)}
                      </span>
                      <span title={formatRelativeDate(conflict.source_meta.updated_at)}>
                        {sourceTimestamp}
                      </span>
                    </div>
                  </div>

                  <div className="rounded-lg border bg-muted/40 p-2.5 space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-foreground">Destino (Existente)</span>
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

                {/* Suppression Note */}
                {isSuppressed && (
                  <p className="text-[11px] font-medium text-muted-foreground italic">
                    Incluido en la decisión de la carpeta padre
                  </p>
                )}

                {/* Per-row Segmented Action Selector */}
                <div
                  role="radiogroup"
                  aria-label={`Acción para ${conflict.source_meta.name}`}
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
                        disabled={isSuppressed || submitting}
                        onClick={() => handleSetRowAction(conflict.conflict_id, action)}
                        className={cn(
                          'px-2.5 py-1.5 rounded-lg border text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-60',
                          isSelected
                            ? 'bg-primary text-primary-foreground border-primary shadow-xs'
                            : 'bg-background text-foreground hover:bg-accent'
                        )}
                      >
                        {getActionLabel(conflict.conflict_type, action)}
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
              disabled={submitting}
              onClick={onCancel}
              className="px-4 py-2 rounded-xl border text-sm font-medium hover:bg-accent transition-colors disabled:opacity-50"
            >
              Cancelar
            </button>
            <button
              type="button"
              disabled={submitting}
              onClick={handleConfirm}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-primary text-primary-foreground text-sm font-medium hover:opacity-95 transition-opacity disabled:opacity-60"
            >
              {submitting && <Loader2 className="w-4 h-4 animate-spin" />}
              Confirmar operación
            </button>
          </div>
        </div>
      </div>
    </Dialog>
  );
};
