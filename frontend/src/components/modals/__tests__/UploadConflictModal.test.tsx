// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UploadConflictModal } from '../UploadConflictModal';
import type { PendingUploadConflictBatch } from '@/stores/uploadStore';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SAMPLE_BATCH: PendingUploadConflictBatch = {
  id: 'batch-1',
  spaceId: 'space-1',
  parentId: null,
  chunkSize: 10 * 1024 * 1024,
  targetFolderName: 'Mi Unidad',
  entries: [
    {
      clientId: '0',
      file: new File(['aaa'], 'contrato.pdf', { type: 'application/pdf' }),
      relativePath: 'CASA/EMASESA AGUA/contrato.pdf',
    },
    {
      clientId: '1',
      file: new File(['bbb'], 'foto.jpg', { type: 'image/jpeg' }),
      relativePath: 'CASA/EMASESA AGUA/foto.jpg',
    },
    {
      clientId: '2',
      file: new File(['ccc'], 'nuevo.txt', { type: 'text/plain' }),
      relativePath: 'CASA/nuevo.txt',
    },
  ],
  conflicts: [
    {
      client_id: '0',
      relative_path: 'CASA/EMASESA AGUA/contrato.pdf',
      filename: 'contrato.pdf',
      source_size_bytes: 2048,
      source_updated_at: '2027-01-02T10:00:00Z',
      conflict_type: 'file_vs_file',
      reason: 'name_collision',
      target_meta: {
        id: 'tgt-1',
        name: 'contrato.pdf',
        size_bytes: 2048,
        updated_at: '2027-01-01T10:00:00Z',
        mime_type: 'application/pdf',
        sha256: 'abc',
        is_folder: false,
      },
      is_identical_content: true,
      allowed_actions: ['replace_version', 'keep_both', 'skip'],
    },
    {
      client_id: '1',
      relative_path: 'CASA/EMASESA AGUA/foto.jpg',
      filename: 'foto.jpg',
      source_size_bytes: 4096,
      source_updated_at: '2027-01-02T10:05:00Z',
      conflict_type: 'file_vs_file',
      reason: 'name_collision',
      target_meta: {
        id: 'tgt-2',
        name: 'foto.jpg',
        size_bytes: 3072,
        updated_at: '2027-01-01T10:05:00Z',
        mime_type: 'image/jpeg',
        sha256: 'def',
        is_folder: false,
      },
      is_identical_content: false,
      allowed_actions: ['replace_version', 'keep_both', 'skip'],
    },
  ],
  totalFiles: 3,
  newFilesCount: 1,
  totalBytesRequired: 6144,
  availableQuotaBytes: 1024 * 1024,
};

describe('UploadConflictModal', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    document.body.innerHTML = '';
  });

  it('shows conflict counts, relative paths, identical badge, and submits selected actions', async () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();

    await act(async () => {
      root.render(
        <UploadConflictModal
          open
          batch={SAMPLE_BATCH}
          onCancel={onCancel}
          onConfirm={onConfirm}
        />
      );
    });

    const bodyText = document.body.textContent ?? '';
    expect(bodyText).toContain('2 archivos ya existen en «Mi Unidad»');
    expect(bodyText).toContain('1 idéntico');
    expect(bodyText).toContain('1 distinto');
    expect(bodyText).toContain('1 archivo nuevo sin conflicto');
    expect(bodyText).toContain('CASA/EMASESA AGUA/contrato.pdf');
    expect(bodyText).toContain('Contenido idéntico');
    expect(bodyText).toContain('Contenido distinto');
    expect(bodyText).toContain('Omitir idénticos (1)');

    // Click "Reemplazar todos" then "Omitir idénticos (1)"
    const buttons = Array.from(document.body.querySelectorAll('button'));
    const replaceAllBtn = buttons.find((b) => b.textContent?.includes('Reemplazar todos'));
    const skipIdenticalBtn = buttons.find((b) => b.textContent?.includes('Omitir idénticos'));
    const confirmBtn = buttons.find((b) => b.textContent?.includes('Confirmar subida'));

    expect(replaceAllBtn).toBeTruthy();
    expect(skipIdenticalBtn).toBeTruthy();
    expect(confirmBtn).toBeTruthy();

    await act(async () => {
      replaceAllBtn!.click();
    });
    await act(async () => {
      skipIdenticalBtn!.click();
    });
    await act(async () => {
      confirmBtn!.click();
    });

    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onConfirm).toHaveBeenCalledWith({
      '0': 'skip',
      '1': 'replace_version',
    });
  });
});
