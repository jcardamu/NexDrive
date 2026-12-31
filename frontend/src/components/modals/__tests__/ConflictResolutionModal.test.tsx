// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConflictResolutionModal } from '../ConflictResolutionModal';
import type { TransferPreflightResponse } from '@/types/api';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SAMPLE_PREFLIGHT: TransferPreflightResponse = {
  operation: 'move',
  target_space_id: 'space-1',
  target_parent_id: 'folder-dest',
  target_folder_name: 'Documentos',
  can_proceed: true,
  total_bytes_required: 4096,
  available_quota_bytes: 1024 * 1024,
  blocked_errors: [],
  same_folder_no_ops: [],
  same_folder_auto_duplicates: [],
  conflicts: [
    {
      conflict_id: 'c-file',
      conflict_key: 'informe.pdf',
      parent_conflict_id: null,
      source_node_id: 'src-1',
      target_node_id: 'tgt-1',
      conflict_type: 'file_vs_file',
      relative_path: 'informe.pdf',
      source_meta: {
        id: 'src-1',
        name: 'informe.pdf',
        size_bytes: 2048,
        updated_at: '2026-12-20T12:00:00Z',
        mime_type: 'application/pdf',
        sha256: 'abc',
        is_folder: false,
      },
      target_meta: {
        id: 'tgt-1',
        name: 'informe.pdf',
        size_bytes: 2048,
        updated_at: '2026-12-10T12:00:00Z',
        mime_type: 'application/pdf',
        sha256: 'abc',
        is_folder: false,
      },
      is_identical_content: true,
      allowed_actions: ['replace_version', 'keep_both', 'skip'],
    },
    {
      conflict_id: 'c-folder',
      conflict_key: 'Proyectos',
      parent_conflict_id: null,
      source_node_id: 'src-2',
      target_node_id: 'tgt-2',
      conflict_type: 'folder_vs_folder',
      relative_path: 'Proyectos',
      source_meta: {
        id: 'src-2',
        name: 'Proyectos',
        size_bytes: 0,
        updated_at: '2026-12-18T08:00:00Z',
        mime_type: '',
        is_folder: true,
      },
      target_meta: {
        id: 'tgt-2',
        name: 'Proyectos',
        size_bytes: 0,
        updated_at: '2026-12-15T08:00:00Z',
        mime_type: '',
        is_folder: true,
      },
      is_identical_content: false,
      allowed_actions: ['merge', 'keep_both', 'skip'],
    },
    {
      conflict_id: 'c-child',
      conflict_key: 'Proyectos/notas.txt',
      parent_conflict_id: 'c-folder',
      source_node_id: 'src-3',
      target_node_id: 'tgt-3',
      conflict_type: 'file_vs_file',
      relative_path: 'Proyectos/notas.txt',
      source_meta: {
        id: 'src-3',
        name: 'notas.txt',
        size_bytes: 512,
        updated_at: '2026-12-17T08:00:00Z',
        mime_type: 'text/plain',
        is_folder: false,
      },
      target_meta: {
        id: 'tgt-3',
        name: 'notas.txt',
        size_bytes: 1024,
        updated_at: '2026-12-19T08:00:00Z',
        mime_type: 'text/plain',
        is_folder: false,
      },
      is_identical_content: false,
      allowed_actions: ['replace_version', 'keep_both', 'skip'],
    },
    {
      conflict_id: 'c-mismatch',
      conflict_key: 'datos',
      parent_conflict_id: null,
      source_node_id: 'src-4',
      target_node_id: 'tgt-4',
      conflict_type: 'type_mismatch',
      relative_path: 'datos',
      source_meta: {
        id: 'src-4',
        name: 'datos',
        size_bytes: 0,
        updated_at: '2026-12-17T08:00:00Z',
        mime_type: '',
        is_folder: true,
      },
      target_meta: {
        id: 'tgt-4',
        name: 'datos',
        size_bytes: 128,
        updated_at: '2026-12-17T08:00:00Z',
        mime_type: 'text/plain',
        is_folder: false,
      },
      is_identical_content: false,
      allowed_actions: ['keep_both', 'skip'],
    },
  ],
};

function findButton(text: string): HTMLButtonElement | undefined {
  return Array.from(document.body.querySelectorAll('button')).find((b) =>
    b.textContent?.trim().includes(text)
  ) as HTMLButtonElement | undefined;
}

describe('ConflictResolutionModal', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  const renderModal = async (
    overrides: Partial<React.ComponentProps<typeof ConflictResolutionModal>> = {}
  ) => {
    const onCancel = overrides.onCancel ?? vi.fn();
    const onConfirm = overrides.onConfirm ?? vi.fn();
    await act(async () => {
      root.render(
        React.createElement(ConflictResolutionModal, {
          open: true,
          preflight: SAMPLE_PREFLIGHT,
          submitting: false,
          onCancel,
          onConfirm,
          ...overrides,
        })
      );
    });
    return { onCancel, onConfirm };
  };

  it('renders Spanish title, operation badge, comparison badges, and quick global actions', async () => {
    await renderModal();

    const bodyText = document.body.textContent ?? '';
    expect(bodyText).toContain('4 conflictos de nombre en «Documentos»');
    expect(bodyText).toContain('Mover');
    expect(bodyText).toContain('Contenido idéntico');
    expect(bodyText).toContain('Tipo distinto');
    expect(bodyText).toContain('Más reciente');
    expect(bodyText).toContain('Proyectos/notas.txt');

    // Quick global actions bar present for > 1 conflict
    expect(findButton('Reemplazar todos')).toBeTruthy();
    expect(findButton('Combinar carpetas')).toBeTruthy();
    expect(findButton('Conservar todos')).toBeTruthy();
    expect(findButton('Omitir todos')).toBeTruthy();
  });

  it('never shows replace or merge buttons for type_mismatch conflicts', async () => {
    await renderModal();

    const mismatchRow = document.body.querySelector('[data-conflict-id="c-mismatch"]');
    expect(mismatchRow).toBeTruthy();
    const labels = Array.from(mismatchRow!.querySelectorAll('[role="radio"]')).map((b) =>
      b.textContent?.trim()
    );
    expect(labels).toEqual(['Conservar ambos', 'Omitir']);
  });

  it('applies bulk replace_files only to file_vs_file and confirms expected payload', async () => {
    const { onConfirm } = await renderModal();

    await act(async () => {
      findButton('Reemplazar todos')!.click();
    });

    await act(async () => {
      findButton('Confirmar operación')!.click();
    });

    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onConfirm).toHaveBeenCalledWith({
      'c-file': 'replace_version',
      'c-folder': 'merge',
      'c-child': 'replace_version',
      'c-mismatch': 'keep_both',
    });
  });

  it('dims nested child conflict and disables its selector when parent folder is skip or keep_both', async () => {
    await renderModal();

    const childRowBefore = document.body.querySelector('[data-conflict-id="c-child"]');
    expect(childRowBefore?.getAttribute('data-suppressed')).toBe('false');

    const folderRow = document.body.querySelector('[data-conflict-id="c-folder"]')!;
    const skipFolderBtn = Array.from(folderRow.querySelectorAll('[role="radio"]')).find((b) =>
      b.textContent?.trim() === 'Omitir'
    ) as HTMLButtonElement;

    await act(async () => {
      skipFolderBtn.click();
    });

    const childRowAfter = document.body.querySelector('[data-conflict-id="c-child"]')!;
    expect(childRowAfter.getAttribute('data-suppressed')).toBe('true');
    expect(childRowAfter.className).toContain('opacity-50');
    expect(childRowAfter.textContent).toContain('Incluido en la decisión de la carpeta padre');

    const childRadios = Array.from(
      childRowAfter.querySelectorAll('[role="radio"]')
    ) as HTMLButtonElement[];
    expect(childRadios.length).toBeGreaterThan(0);
    expect(childRadios.every((btn) => btn.disabled)).toBe(true);
  });

  it('disables confirm and cancel buttons and shows spinner while submitting', async () => {
    await renderModal({ submitting: true });

    const confirmBtn = findButton('Confirmar operación')!;
    const cancelBtn = findButton('Cancelar')!;
    expect(confirmBtn.disabled).toBe(true);
    expect(cancelBtn.disabled).toBe(true);
    expect(confirmBtn.querySelector('svg')).toBeTruthy();
  });

  it('hides Más reciente badge when is_identical_content is true or timestamps tie within 1s', async () => {
    await renderModal({
      preflight: {
        ...SAMPLE_PREFLIGHT,
        conflicts: [
          SAMPLE_PREFLIGHT.conflicts[0], // c-file has is_identical_content: true and 10-day gap
          {
            ...SAMPLE_PREFLIGHT.conflicts[2],
            conflict_id: 'c-subsec',
            parent_conflict_id: null,
            source_meta: {
              ...SAMPLE_PREFLIGHT.conflicts[2].source_meta,
              updated_at: '2026-12-20T12:00:00.200Z',
            },
            target_meta: {
              ...SAMPLE_PREFLIGHT.conflicts[2].target_meta,
              updated_at: '2026-12-20T12:00:00.900Z',
            },
          },
        ],
      },
    });

    const identicalRow = document.body.querySelector('[data-conflict-id="c-file"]')!;
    expect(identicalRow.textContent).toContain('Contenido idéntico');
    expect(identicalRow.textContent).not.toContain('Más reciente');

    const subsecRow = document.body.querySelector('[data-conflict-id="c-subsec"]')!;
    expect(subsecRow.textContent).not.toContain('Más reciente');
  });

  it('shows seconds when newer side shares the same minute and renders exact filenames on case collision', async () => {
    await renderModal({
      preflight: {
        ...SAMPLE_PREFLIGHT,
        conflicts: [
          {
            conflict_id: 'c-case',
            conflict_key: 'foto.png',
            parent_conflict_id: null,
            source_node_id: 'src-case',
            target_node_id: 'tgt-case',
            conflict_type: 'file_vs_file',
            relative_path: 'foto.png',
            source_meta: {
              id: 'src-case',
              name: 'foto.png',
              size_bytes: 1024,
              updated_at: '2026-12-20T12:05:45Z',
              mime_type: 'image/png',
              is_folder: false,
            },
            target_meta: {
              id: 'tgt-case',
              name: 'Foto.PNG',
              size_bytes: 2048,
              updated_at: '2026-12-20T12:05:10Z',
              mime_type: 'image/png',
              is_folder: false,
            },
            is_identical_content: false,
            allowed_actions: ['replace_version', 'keep_both', 'skip'],
          },
        ],
      },
    });

    const caseRow = document.body.querySelector('[data-conflict-id="c-case"]')!;
    const text = caseRow.textContent ?? '';
    expect(text).toContain('Más reciente');
    expect(text).toContain(':45');
    expect(text).toContain(':10');
    expect(text).toContain('foto.png');
    expect(text).toContain('Foto.PNG');
  });
});
