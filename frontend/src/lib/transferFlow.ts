import { ApiError } from '@/api/client';
import type {
  TransferConflictItem,
  TransferExecuteResponse,
  TransferPreflightResponse,
  TransferResolutionAction,
} from '@/types/api';

export type BulkTransferAction = 'replace_files' | 'merge_folders' | 'keep_both' | 'skip';

export interface EffectiveConflictState {
  suppressed: boolean;
  parentAction: 'keep_both' | 'skip' | null;
  effectiveAction: TransferResolutionAction;
}

function getSafeDefaultForConflict(conflict: TransferConflictItem): TransferResolutionAction {
  const allowed = conflict.allowed_actions;
  if (conflict.conflict_type === 'folder_vs_folder' && allowed.includes('merge')) {
    return 'merge';
  }
  if (allowed.includes('keep_both')) {
    return 'keep_both';
  }
  if (allowed.includes('skip')) {
    return 'skip';
  }
  return allowed[0] ?? 'keep_both';
}

export function buildInitialResolutions(
  conflicts: TransferConflictItem[]
): Record<string, TransferResolutionAction> {
  const result: Record<string, TransferResolutionAction> = {};
  for (const conflict of conflicts) {
    result[conflict.conflict_id] = getSafeDefaultForConflict(conflict);
  }
  return result;
}

export function applyBulkResolution(
  conflicts: TransferConflictItem[],
  current: Record<string, TransferResolutionAction>,
  bulkAction: BulkTransferAction
): Record<string, TransferResolutionAction> {
  const next: Record<string, TransferResolutionAction> = { ...current };

  for (const conflict of conflicts) {
    const id = conflict.conflict_id;
    const allowed = conflict.allowed_actions;

    // Ensure every conflict has a valid baseline entry
    if (!next[id] || !allowed.includes(next[id])) {
      next[id] = getSafeDefaultForConflict(conflict);
    }

    switch (bulkAction) {
      case 'replace_files':
        if (
          conflict.conflict_type === 'file_vs_file' &&
          allowed.includes('replace_version')
        ) {
          next[id] = 'replace_version';
        }
        break;
      case 'merge_folders':
        if (
          conflict.conflict_type === 'folder_vs_folder' &&
          allowed.includes('merge')
        ) {
          next[id] = 'merge';
        }
        break;
      case 'keep_both':
        if (allowed.includes('keep_both')) {
          next[id] = 'keep_both';
        }
        break;
      case 'skip':
        if (allowed.includes('skip')) {
          next[id] = 'skip';
        }
        break;
    }
  }

  return next;
}

export function getEffectiveConflictState(
  conflicts: TransferConflictItem[],
  resolutions: Record<string, TransferResolutionAction>
): Record<string, EffectiveConflictState> {
  const byId = new Map<string, TransferConflictItem>();
  for (const conflict of conflicts) {
    byId.set(conflict.conflict_id, conflict);
  }

  const findSuppressingAncestor = (
    conflict: TransferConflictItem
  ): 'keep_both' | 'skip' | null => {
    const visited = new Set<string>([conflict.conflict_id]);
    let parentId = conflict.parent_conflict_id;

    while (parentId && !visited.has(parentId)) {
      visited.add(parentId);
      const parent = byId.get(parentId);
      if (!parent) break;
      const parentAction = resolutions[parentId] ?? getSafeDefaultForConflict(parent);
      if (parentAction === 'keep_both' || parentAction === 'skip') {
        return parentAction;
      }
      parentId = parent.parent_conflict_id;
    }

    return null;
  };

  const state: Record<string, EffectiveConflictState> = {};
  for (const conflict of conflicts) {
    const parentAction = findSuppressingAncestor(conflict);
    const chosenAction = resolutions[conflict.conflict_id] ?? getSafeDefaultForConflict(conflict);
    state[conflict.conflict_id] = {
      suppressed: parentAction !== null,
      parentAction,
      effectiveAction: parentAction ?? chosenAction,
    };
  }
  return state;
}

export function summarizePlannedResolutions(
  conflicts: TransferConflictItem[],
  resolutions: Record<string, TransferResolutionAction>
): string {
  const effectiveMap = getEffectiveConflictState(conflicts, resolutions);
  let replaceCount = 0;
  let mergeCount = 0;
  let keepBothCount = 0;
  let skipCount = 0;

  for (const conflict of conflicts) {
    const entry = effectiveMap[conflict.conflict_id];
    if (!entry || entry.suppressed) continue;

    switch (entry.effectiveAction) {
      case 'replace_version':
        replaceCount += 1;
        break;
      case 'merge':
        mergeCount += 1;
        break;
      case 'keep_both':
        keepBothCount += 1;
        break;
      case 'skip':
        skipCount += 1;
        break;
    }
  }

  const parts: string[] = [];
  if (replaceCount > 0) {
    parts.push(`${replaceCount} ${replaceCount === 1 ? 'reemplazo' : 'reemplazos'}`);
  }
  if (mergeCount > 0) {
    parts.push(`${mergeCount} ${mergeCount === 1 ? 'fusión' : 'fusiones'}`);
  }
  if (keepBothCount > 0) {
    parts.push(`${keepBothCount} ${keepBothCount === 1 ? 'renombrado' : 'renombrados'}`);
  }
  if (skipCount > 0) {
    parts.push(`${skipCount} ${skipCount === 1 ? 'omitido' : 'omitidos'}`);
  }

  return parts.join(' · ');
}

export function formatTransferSummaryToast(res: TransferExecuteResponse): string {
  const { summary, operation, items } = res;
  const autoDuplicated = items.filter((item) => item.action === 'auto_duplicated').length;
  const noOps = items.filter((item) => item.action === 'no_op').length;
  const effectiveRenamed = Math.max(0, summary.renamed - autoDuplicated);

  const details: string[] = [];
  if (summary.replaced_as_version > 0) {
    details.push(
      summary.replaced_as_version === 1
        ? '1 reemplazado como nueva versión'
        : `${summary.replaced_as_version} reemplazados como nueva versión`
    );
  }
  if (summary.merged > 0) {
    details.push(
      summary.merged === 1 ? '1 combinado' : `${summary.merged} combinados`
    );
  }
  if (effectiveRenamed > 0) {
    details.push(
      effectiveRenamed === 1 ? '1 renombrado' : `${effectiveRenamed} renombrados`
    );
  }
  if (autoDuplicated > 0) {
    details.push(
      autoDuplicated === 1
        ? '1 duplicado automáticamente'
        : `${autoDuplicated} duplicados automáticamente`
    );
  }
  if (noOps > 0) {
    details.push(noOps === 1 ? '1 sin cambios' : `${noOps} sin cambios`);
  }
  if (summary.skipped > 0) {
    details.push(
      summary.skipped === 1 ? '1 omitido' : `${summary.skipped} omitidos`
    );
  }
  if (summary.failed > 0) {
    details.push(summary.failed === 1 ? '1 error' : `${summary.failed} errores`);
  }

  if (autoDuplicated === 1 && summary.succeeded === 1 && details.length === 1) {
    details[0] = 'duplicado automáticamente';
  }

  const detailText = details.length > 0 ? ` (${details.join(', ')})` : '';

  if (summary.succeeded > 0) {
    const noun = summary.succeeded === 1 ? 'elemento' : 'elementos';
    const verb =
      operation === 'move'
        ? summary.succeeded === 1
          ? 'movido'
          : 'movidos'
        : summary.succeeded === 1
          ? 'copiado'
          : 'copiados';
    return `${summary.succeeded} ${noun} ${verb}${detailText}`;
  }

  if (summary.failed > 0) {
    const opVerb = operation === 'move' ? 'mover' : 'copiar';
    return `No se pudo ${opVerb} ningún elemento${detailText}`;
  }

  if (summary.skipped > 0 && noOps === 0) {
    return summary.skipped === 1
      ? '1 elemento omitido'
      : `${summary.skipped} elementos omitidos`;
  }

  if (noOps > 0 && summary.skipped === 0) {
    return noOps === 1
      ? 'El elemento ya está en esta carpeta'
      : 'Los elementos ya están en esta carpeta';
  }

  if (detailText) {
    const pastVerb = operation === 'move' ? 'movidos' : 'copiados';
    return `Sin elementos ${pastVerb}${detailText}`;
  }

  return 'No se realizaron cambios';
}

export function extractConflictPreflight(err: unknown): TransferPreflightResponse | null {
  if (!(err instanceof ApiError) || err.status !== 409) {
    return null;
  }
  if (!err.data || typeof err.data !== 'object') {
    return null;
  }
  const body = err.data as Record<string, unknown>;
  const preflight = body.preflight;
  if (!preflight || typeof preflight !== 'object') {
    return null;
  }
  const candidate = preflight as Partial<TransferPreflightResponse>;
  if (
    (candidate.operation !== 'move' && candidate.operation !== 'copy') ||
    !Array.isArray(candidate.conflicts)
  ) {
    return null;
  }
  return candidate as TransferPreflightResponse;
}
