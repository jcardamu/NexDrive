import { describe, expect, it, vi, beforeEach } from 'vitest';
import {
  applyBulkUploadResolution,
  buildInitialUploadResolutions,
  resolvePendingUploadBatch,
  runUploadWithPreflight,
  summarizeUploadResolutions,
} from '../uploadPreflight';
import { useUploadStore } from '@/stores/uploadStore';
import { api } from '@/api/client';
import type { UploadConflictItem } from '@/types/api';

vi.mock('@/api/client', async () => {
  const actual = await vi.importActual<typeof import('@/api/client')>('@/api/client');
  return {
    ...actual,
    api: {
      ...actual.api,
      uploadPreflight: vi.fn(),
    },
  };
});

vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    loading: vi.fn(() => 'loading-id'),
    dismiss: vi.fn(),
  },
}));

const makeConflict = (overrides: Partial<UploadConflictItem>): UploadConflictItem => ({
  client_id: '0',
  relative_path: 'CASA/EMASESA AGUA/contrato.pdf',
  filename: 'contrato.pdf',
  source_size_bytes: 1024,
  source_updated_at: '2027-01-02T10:00:00Z',
  conflict_type: 'file_vs_file',
  reason: 'name_collision',
  target_meta: {
    id: 'tgt-1',
    name: 'contrato.pdf',
    size_bytes: 1024,
    updated_at: '2027-01-01T10:00:00Z',
    mime_type: 'application/pdf',
    sha256: 'abc123',
    is_folder: false,
  },
  is_identical_content: false,
  allowed_actions: ['replace_version', 'keep_both', 'skip'],
  ...overrides,
});

describe('uploadPreflight helpers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useUploadStore.setState({ items: [], pendingConflictBatches: [], minimized: false });
  });

  it('defaults identical files to skip, different files to keep_both, and type mismatches to skip', () => {
    const conflicts: UploadConflictItem[] = [
      makeConflict({ client_id: '0', is_identical_content: true }),
      makeConflict({ client_id: '1', is_identical_content: false }),
      makeConflict({
        client_id: '2',
        conflict_type: 'type_mismatch',
        reason: 'target_is_folder',
        allowed_actions: ['keep_both', 'skip'],
      }),
    ];

    const res = buildInitialUploadResolutions(conflicts);
    expect(res).toEqual({
      '0': 'skip',
      '1': 'keep_both',
      '2': 'skip',
    });
  });

  it('applies bulk actions respecting allowed_actions and identical flags', () => {
    const conflicts: UploadConflictItem[] = [
      makeConflict({ client_id: '0', is_identical_content: true }),
      makeConflict({ client_id: '1', is_identical_content: false }),
      makeConflict({
        client_id: '2',
        conflict_type: 'type_mismatch',
        reason: 'path_segment_is_file',
        allowed_actions: ['skip'],
      }),
    ];

    const afterReplace = applyBulkUploadResolution(
      conflicts,
      buildInitialUploadResolutions(conflicts),
      'replace_files'
    );
    expect(afterReplace).toEqual({
      '0': 'replace_version',
      '1': 'replace_version',
      '2': 'skip',
    });

    const afterSkipIdentical = applyBulkUploadResolution(
      conflicts,
      afterReplace,
      'skip_identical'
    );
    expect(afterSkipIdentical).toEqual({
      '0': 'skip',
      '1': 'replace_version',
      '2': 'skip',
    });
  });

  it('summarizes upload actions in Spanish accurately', () => {
    const conflicts: UploadConflictItem[] = [
      makeConflict({ client_id: '0' }),
      makeConflict({ client_id: '1' }),
      makeConflict({ client_id: '2' }),
    ];
    const summary = summarizeUploadResolutions(
      conflicts,
      { '0': 'skip', '1': 'replace_version', '2': 'keep_both' },
      2
    );
    expect(summary).toBe('1 reemplazado · 1 renombrado · 1 omitido · 2 nuevos se subirán');
  });

  it('enqueues immediately when preflight returns zero conflicts', async () => {
    vi.mocked(api.uploadPreflight).mockResolvedValueOnce({
      space_id: 'sp-1',
      parent_id: null,
      target_folder_name: 'Mi Unidad',
      total_files: 1,
      new_files_count: 1,
      total_bytes_required: 5,
      available_quota_bytes: 1000,
      conflicts: [],
    });

    const file = new File(['hello'], 'nuevo.txt', { type: 'text/plain' });
    await runUploadWithPreflight({
      traversed: [{ file, relativePath: 'CASA/nuevo.txt' }],
      spaceId: 'sp-1',
      parentId: null,
      chunkSize: 10 * 1024 * 1024,
    });

    expect(useUploadStore.getState().pendingConflictBatches).toHaveLength(0);
    expect(useUploadStore.getState().items).toHaveLength(1);
    expect(useUploadStore.getState().items[0].relativePath).toBe('CASA/nuevo.txt');
  });

  it('opens pendingConflictBatch instead of duplicating when folder drop has conflicts', async () => {
    const file = new File(['hello'], 'foto.jpg', { type: 'image/jpeg' });
    vi.mocked(api.uploadPreflight).mockResolvedValueOnce({
      space_id: 'sp-1',
      parent_id: null,
      target_folder_name: 'Mi Unidad',
      total_files: 2,
      new_files_count: 1,
      total_bytes_required: 10,
      available_quota_bytes: 1000,
      conflicts: [
        makeConflict({
          client_id: '0',
          filename: 'foto.jpg',
          relative_path: 'CASA/EMASESA AGUA/foto.jpg',
          source_size_bytes: 5,
          target_meta: {
            id: 'tgt-1',
            name: 'foto.jpg',
            size_bytes: 5,
            updated_at: '2027-01-01T10:00:00Z',
            mime_type: 'image/jpeg',
            sha256: null,
            is_folder: false,
          },
        }),
      ],
    });

    const newFile = new File(['world'], 'extra.jpg', { type: 'image/jpeg' });
    await runUploadWithPreflight({
      traversed: [
        { file, relativePath: 'CASA/EMASESA AGUA/foto.jpg' },
        { file: newFile, relativePath: 'CASA/EMASESA AGUA/extra.jpg' },
      ],
      spaceId: 'sp-1',
      parentId: null,
      chunkSize: 10 * 1024 * 1024,
    });

    expect(useUploadStore.getState().items).toHaveLength(0);
    const batches = useUploadStore.getState().pendingConflictBatches;
    expect(batches).toHaveLength(1);
    expect(batches[0].conflicts).toHaveLength(1);
    expect(batches[0].newFilesCount).toBe(1);

    // Resolve: skip the conflicting file, upload only the new file
    const result = resolvePendingUploadBatch(batches[0], { '0': 'skip' });
    expect(result).toEqual({ uploadedCount: 1, skippedCount: 1 });
    expect(useUploadStore.getState().pendingConflictBatches).toHaveLength(0);
    expect(useUploadStore.getState().items).toHaveLength(1);
    expect(useUploadStore.getState().items[0].filename).toBe('extra.jpg');
  });

  it('maps replace_version to replace strategy and keep_both to rename strategy', () => {
    const f1 = new File(['a'], 'a.txt', { type: 'text/plain' });
    const f2 = new File(['b'], 'b.txt', { type: 'text/plain' });
    const batch = {
      id: 'b-1',
      spaceId: 'sp-1',
      parentId: null,
      chunkSize: 10 * 1024 * 1024,
      targetFolderName: 'Mi Unidad',
      entries: [
        { clientId: '0', file: f1, relativePath: 'CASA/a.txt' },
        { clientId: '1', file: f2, relativePath: 'CASA/b.txt' },
      ],
      conflicts: [
        makeConflict({ client_id: '0', filename: 'a.txt', relative_path: 'CASA/a.txt' }),
        makeConflict({ client_id: '1', filename: 'b.txt', relative_path: 'CASA/b.txt' }),
      ],
      totalFiles: 2,
      newFilesCount: 0,
      totalBytesRequired: 2,
      availableQuotaBytes: 1000,
    };

    const result = resolvePendingUploadBatch(batch, {
      '0': 'replace_version',
      '1': 'keep_both',
    });
    expect(result).toEqual({ uploadedCount: 2, skippedCount: 0 });
    const items = useUploadStore.getState().items;
    expect(items.find((i) => i.filename === 'a.txt')?.conflictStrategy).toBe('replace');
    expect(items.find((i) => i.filename === 'b.txt')?.conflictStrategy).toBe('rename');
  });
});
