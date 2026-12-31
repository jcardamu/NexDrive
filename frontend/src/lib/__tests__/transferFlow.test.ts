import { describe, expect, it } from 'vitest';
import { ApiError } from '@/api/client';
import {
  applyBulkResolution,
  buildInitialResolutions,
  extractConflictPreflight,
  formatTransferSummaryToast,
  getEffectiveConflictState,
  summarizePlannedResolutions,
} from '../transferFlow';
import { formatUserJobError } from '../jobHelpers';
import type {
  TransferConflictItem,
  TransferExecuteResponse,
  TransferPreflightResponse,
} from '@/types/api';

function makeConflict(
  overrides: Partial<TransferConflictItem> & {
    conflict_id: string;
    conflict_type: TransferConflictItem['conflict_type'];
  }
): TransferConflictItem {
  const isFolderSource = overrides.conflict_type === 'folder_vs_folder';
  const defaultAllowed: TransferConflictItem['allowed_actions'] =
    overrides.conflict_type === 'file_vs_file'
      ? ['replace_version', 'keep_both', 'skip']
      : overrides.conflict_type === 'folder_vs_folder'
        ? ['merge', 'keep_both', 'skip']
        : ['keep_both', 'skip'];

  return {
    conflict_key: overrides.conflict_id,
    parent_conflict_id: null,
    source_node_id: `src-${overrides.conflict_id}`,
    target_node_id: `tgt-${overrides.conflict_id}`,
    relative_path: `item-${overrides.conflict_id}`,
    source_meta: {
      id: `src-${overrides.conflict_id}`,
      name: `item-${overrides.conflict_id}`,
      size_bytes: isFolderSource ? 0 : 1024,
      updated_at: '2026-12-02T10:00:00Z',
      mime_type: isFolderSource ? '' : 'text/plain',
      is_folder: isFolderSource,
    },
    target_meta: {
      id: `tgt-${overrides.conflict_id}`,
      name: `item-${overrides.conflict_id}`,
      size_bytes: isFolderSource ? 0 : 512,
      updated_at: '2026-12-01T10:00:00Z',
      mime_type: isFolderSource ? '' : 'text/plain',
      is_folder: isFolderSource,
    },
    is_identical_content: false,
    allowed_actions: defaultAllowed,
    ...overrides,
  };
}

describe('transferFlow helpers', () => {
  const fileConflict = makeConflict({
    conflict_id: 'c-file',
    conflict_type: 'file_vs_file',
  });
  const folderConflict = makeConflict({
    conflict_id: 'c-folder',
    conflict_type: 'folder_vs_folder',
  });
  const nestedFileConflict = makeConflict({
    conflict_id: 'c-nested',
    conflict_type: 'file_vs_file',
    parent_conflict_id: 'c-folder',
    relative_path: 'Docs/nested.txt',
  });
  const mismatchConflict = makeConflict({
    conflict_id: 'c-mismatch',
    conflict_type: 'type_mismatch',
  });

  const allConflicts = [fileConflict, folderConflict, nestedFileConflict, mismatchConflict];

  it('buildInitialResolutions chooses safe defaults', () => {
    const initial = buildInitialResolutions(allConflicts);
    expect(initial).toEqual({
      'c-file': 'keep_both',
      'c-folder': 'merge',
      'c-nested': 'keep_both',
      'c-mismatch': 'keep_both',
    });
  });

  it('applyBulkResolution never corrupts type_mismatch or incompatible types', () => {
    const initial = buildInitialResolutions(allConflicts);

    const afterReplace = applyBulkResolution(allConflicts, initial, 'replace_files');
    expect(afterReplace['c-file']).toBe('replace_version');
    expect(afterReplace['c-nested']).toBe('replace_version');
    expect(afterReplace['c-folder']).toBe('merge');
    expect(afterReplace['c-mismatch']).toBe('keep_both');

    const afterMerge = applyBulkResolution(allConflicts, afterReplace, 'merge_folders');
    expect(afterMerge['c-file']).toBe('replace_version');
    expect(afterMerge['c-folder']).toBe('merge');
    expect(afterMerge['c-mismatch']).toBe('keep_both');

    const afterKeepBoth = applyBulkResolution(allConflicts, afterMerge, 'keep_both');
    expect(Object.values(afterKeepBoth)).toEqual([
      'keep_both',
      'keep_both',
      'keep_both',
      'keep_both',
    ]);

    const afterSkip = applyBulkResolution(allConflicts, afterKeepBoth, 'skip');
    expect(Object.values(afterSkip)).toEqual(['skip', 'skip', 'skip', 'skip']);
  });

  it('getEffectiveConflictState suppresses descendants when ancestor is keep_both or skip', () => {
    const grandChild = makeConflict({
      conflict_id: 'c-grand',
      conflict_type: 'file_vs_file',
      parent_conflict_id: 'c-sub',
    });
    const subFolder = makeConflict({
      conflict_id: 'c-sub',
      conflict_type: 'folder_vs_folder',
      parent_conflict_id: 'c-folder',
    });
    const tree = [folderConflict, subFolder, grandChild];

    // When parent is merge, children remain active
    const mergedState = getEffectiveConflictState(tree, {
      'c-folder': 'merge',
      'c-sub': 'merge',
      'c-grand': 'replace_version',
    });
    expect(mergedState['c-sub'].suppressed).toBe(false);
    expect(mergedState['c-grand'].suppressed).toBe(false);
    expect(mergedState['c-grand'].effectiveAction).toBe('replace_version');

    // When root parent is skip, all descendants are suppressed
    const skippedState = getEffectiveConflictState(tree, {
      'c-folder': 'skip',
      'c-sub': 'merge',
      'c-grand': 'replace_version',
    });
    expect(skippedState['c-folder'].suppressed).toBe(false);
    expect(skippedState['c-sub'].suppressed).toBe(true);
    expect(skippedState['c-sub'].parentAction).toBe('skip');
    expect(skippedState['c-grand'].suppressed).toBe(true);
    expect(skippedState['c-grand'].effectiveAction).toBe('skip');

    // When root parent is keep_both, children are suppressed with keep_both
    const keepBothState = getEffectiveConflictState(tree, {
      'c-folder': 'keep_both',
      'c-sub': 'merge',
      'c-grand': 'replace_version',
    });
    expect(keepBothState['c-sub'].suppressed).toBe(true);
    expect(keepBothState['c-sub'].effectiveAction).toBe('keep_both');
    expect(keepBothState['c-grand'].suppressed).toBe(true);
  });

  it('getEffectiveConflictState handles cycles safely', () => {
    const a = makeConflict({
      conflict_id: 'a',
      conflict_type: 'folder_vs_folder',
      parent_conflict_id: 'b',
    });
    const b = makeConflict({
      conflict_id: 'b',
      conflict_type: 'folder_vs_folder',
      parent_conflict_id: 'a',
    });
    const res = getEffectiveConflictState([a, b], { a: 'merge', b: 'merge' });
    expect(res.a.suppressed).toBe(false);
    expect(res.b.suppressed).toBe(false);
  });

  it('summarizePlannedResolutions formats Spanish singular/plural counts excluding suppressed children', () => {
    const summary = summarizePlannedResolutions(allConflicts, {
      'c-file': 'replace_version',
      'c-folder': 'merge',
      'c-nested': 'replace_version',
      'c-mismatch': 'skip',
    });
    expect(summary).toBe('2 reemplazos · 1 fusión · 1 omitido');

    const suppressedSummary = summarizePlannedResolutions(allConflicts, {
      'c-file': 'keep_both',
      'c-folder': 'skip',
      'c-nested': 'replace_version',
      'c-mismatch': 'skip',
    });
    expect(suppressedSummary).toBe('1 renombrado · 2 omitidos');

    const pluralMerges = summarizePlannedResolutions(
      [
        makeConflict({ conflict_id: 'f1', conflict_type: 'folder_vs_folder' }),
        makeConflict({ conflict_id: 'f2', conflict_type: 'folder_vs_folder' }),
      ],
      { f1: 'merge', f2: 'merge' }
    );
    expect(pluralMerges).toBe('2 fusiones');
  });

  it('formatTransferSummaryToast produces concise Spanish summaries for move, copy, auto_duplicated, no_op, skipped, and failed', () => {
    const moveRes: TransferExecuteResponse = {
      operation: 'move',
      target_space_id: 'sp-1',
      target_parent_id: null,
      summary: {
        succeeded: 4,
        replaced_as_version: 1,
        merged: 0,
        renamed: 0,
        skipped: 1,
        failed: 0,
      },
      items: [],
    };
    expect(formatTransferSummaryToast(moveRes)).toBe(
      '4 elementos movidos (1 reemplazado como nueva versión, 1 omitido)'
    );

    const copyAutoDup: TransferExecuteResponse = {
      operation: 'copy',
      target_space_id: 'sp-1',
      target_parent_id: 'p-1',
      summary: {
        succeeded: 2,
        replaced_as_version: 0,
        merged: 0,
        renamed: 0,
        skipped: 0,
        failed: 0,
      },
      items: [
        { source_node_id: '1', result_node_id: '1b', name: 'a (copia).txt', action: 'auto_duplicated' },
        { source_node_id: '2', result_node_id: '2b', name: 'b (copia).txt', action: 'auto_duplicated' },
      ],
    };
    expect(formatTransferSummaryToast(copyAutoDup)).toBe(
      '2 elementos copiados (2 duplicados automáticamente)'
    );

    const singleNoOp: TransferExecuteResponse = {
      operation: 'move',
      target_space_id: 'sp-1',
      target_parent_id: null,
      summary: {
        succeeded: 0,
        replaced_as_version: 0,
        merged: 0,
        renamed: 0,
        skipped: 0,
        failed: 0,
      },
      items: [{ source_node_id: '1', result_node_id: '1', name: 'a.txt', action: 'no_op' }],
    };
    expect(formatTransferSummaryToast(singleNoOp)).toBe(
      'El elemento ya está en esta carpeta'
    );

    const allFailed: TransferExecuteResponse = {
      operation: 'copy',
      target_space_id: 'sp-1',
      target_parent_id: null,
      summary: {
        succeeded: 0,
        replaced_as_version: 0,
        merged: 0,
        renamed: 0,
        skipped: 0,
        failed: 2,
      },
      items: [],
    };
    expect(formatTransferSummaryToast(allFailed)).toBe(
      'No se pudo copiar ningún elemento (2 errores)'
    );

    const singleMove: TransferExecuteResponse = {
      operation: 'move',
      target_space_id: 'sp-1',
      target_parent_id: null,
      summary: {
        succeeded: 1,
        replaced_as_version: 0,
        merged: 0,
        renamed: 0,
        skipped: 0,
        failed: 0,
      },
      items: [{ source_node_id: '1', result_node_id: '1', name: 'doc.pdf', action: 'moved' }],
    };
    expect(formatTransferSummaryToast(singleMove)).toBe('1 elemento movido');

    const singleAutoDupClean: TransferExecuteResponse = {
      operation: 'copy',
      target_space_id: 'sp-1',
      target_parent_id: 'p-1',
      summary: {
        succeeded: 1,
        replaced_as_version: 0,
        merged: 0,
        renamed: 0,
        skipped: 0,
        failed: 0,
      },
      items: [
        { source_node_id: '1', result_node_id: '1b', name: 'a (copia).txt', action: 'auto_duplicated' },
      ],
    };
    expect(formatTransferSummaryToast(singleAutoDupClean)).toBe(
      '1 elemento copiado (duplicado automáticamente)'
    );

    const singleAutoDupLegacyRenamed: TransferExecuteResponse = {
      ...singleAutoDupClean,
      summary: {
        ...singleAutoDupClean.summary,
        renamed: 1,
      },
    };
    expect(formatTransferSummaryToast(singleAutoDupLegacyRenamed)).toBe(
      '1 elemento copiado (duplicado automáticamente)'
    );
  });

  it('formatUserJobError sanitizes internal server errors and preserves friendly messages', () => {
    const fallback =
      'No se pudo procesar el archivo en el servidor. Inténtalo de nuevo más tarde.';

    expect(formatUserJobError('')).toBe('');
    expect(formatUserJobError('   ')).toBe('');
    expect(formatUserJobError(null)).toBe('');
    expect(formatUserJobError(undefined)).toBe('');

    expect(formatUserJobError('exec: "gs": executable file not found in $PATH')).toBe(fallback);
    expect(formatUserJobError('non-retryable job error: qpdf failed: exit status 2')).toBe(
      fallback
    );
    expect(formatUserJobError('gs failed while compressing pdf')).toBe(fallback);
    expect(formatUserJobError('ffmpeg failed with exit status 1')).toBe(fallback);

    expect(formatUserJobError('El archivo está protegido con contraseña.')).toBe(
      'El archivo está protegido con contraseña.'
    );
    expect(formatUserJobError('  No se pudo descargar: URL bloqueada  ')).toBe(
      'No se pudo descargar: URL bloqueada'
    );
  });

  it('extractConflictPreflight only extracts valid preflight from 409 ApiError', () => {
    const preflight: TransferPreflightResponse = {
      operation: 'move',
      target_space_id: 'sp-1',
      target_parent_id: null,
      target_folder_name: 'Documentos',
      can_proceed: true,
      total_bytes_required: 100,
      available_quota_bytes: 5000,
      blocked_errors: [],
      same_folder_no_ops: [],
      same_folder_auto_duplicates: [],
      conflicts: [fileConflict],
    };

    const err409 = new ApiError(
      409,
      'TRANSFER_CONFLICT',
      'Conflict',
      undefined,
      undefined,
      { error: { code: 'TRANSFER_CONFLICT', message: 'Conflict' }, preflight }
    );
    expect(extractConflictPreflight(err409)).toEqual(preflight);

    const err500 = new ApiError(500, 'SERVER_ERROR', 'Boom', undefined, undefined, {
      preflight,
    });
    expect(extractConflictPreflight(err500)).toBeNull();

    const errNoData = new ApiError(409, 'TRANSFER_CONFLICT', 'Conflict');
    expect(extractConflictPreflight(errNoData)).toBeNull();

    expect(extractConflictPreflight(new Error('nope'))).toBeNull();
  });
});
