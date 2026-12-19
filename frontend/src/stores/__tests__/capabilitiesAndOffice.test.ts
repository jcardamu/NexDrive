import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isKnownOfficeExtension,
  isLegacyOfficeFile,
  isTemplateEligibleFile,
  useCapabilitiesStore,
} from '../capabilitiesStore';
import { useOfficeStore } from '../officeStore';
import { pluginRegistry, registerBuiltinPlugins, syncOfficePlugins } from '@/plugins';
import {
  OFFICE_FALLBACK_PLUGIN_ID,
  OFFICE_STUDIO_PLUGIN_ID,
} from '@/plugins/builtins/officeStudio';
import { NATIVE_TEXT_EDITOR_PLUGIN_ID } from '@/plugins/builtins/nativeTextEditor';
import {
  ensureDocExtension,
  makeCollisionSafeFilename,
} from '@/components/modals/NewDocumentModal';
import type { DriveNode } from '@/types/api';

function makeNode(overrides: Partial<DriveNode> = {}): DriveNode {
  return {
    id: '10000000-0000-0000-0000-000000000001',
    space_id: '20000000-0000-0000-0000-000000000002',
    parent_id: null,
    name: 'reporte.docx',
    is_folder: false,
    mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    size_bytes: 1024,
    thumbnail_status: 'none',
    created_at: '2026-12-19T00:00:00Z',
    updated_at: '2026-12-19T00:00:00Z',
    ...overrides,
  };
}

describe('capabilitiesStore & dynamic Office plugin routing', () => {
  beforeEach(() => {
    registerBuiltinPlugins();
    useCapabilitiesStore.getState().resetCapabilities();
    syncOfficePlugins({ officeEnabled: false });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    useCapabilitiesStore.getState().resetCapabilities();
  });

  it('defaults safely to Mode OFF with Markdown editor enabled', () => {
    const state = useCapabilitiesStore.getState();
    expect(state.officeEnabled).toBe(false);
    expect(state.officeReady).toBe(false);
    expect(state.officeStarting).toBe(false);
    expect(state.markdownEditorEnabled).toBe(true);
    expect(state.officeExtensions).toEqual([]);
    expect(state.isOfficeExtension('reporte.docx')).toBe(false);
  });

  it('routes Office files to office-fallback-viewer in Mode OFF while keeping CSV in code-text-viewer', () => {
    expect(pluginRegistry.getViewer(makeNode({ name: 'doc.docx' }))?.id).toBe(
      OFFICE_FALLBACK_PLUGIN_ID
    );
    expect(
      pluginRegistry.getViewer(
        makeNode({
          name: 'sheet.xlsx',
          mime_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        })
      )?.id
    ).toBe(OFFICE_FALLBACK_PLUGIN_ID);
    expect(
      pluginRegistry.getViewer(makeNode({ name: 'data.csv', mime_type: 'text/csv' }))?.id
    ).toBe('code-text-viewer');
    expect(pluginRegistry.getEditor(makeNode({ name: 'doc.docx' }))).toBeUndefined();
    expect(
      pluginRegistry.getEditor(makeNode({ name: 'notes.md', mime_type: 'text/markdown' }))?.id
    ).toBe(NATIVE_TEXT_EDITOR_PLUGIN_ID);
  });

  it('dynamically registers office-studio in Mode ON and removes fallback', () => {
    useCapabilitiesStore.getState().setCapabilities({
      office_enabled: true,
      office_ready: true,
      office_starting: false,
      markdown_editor_enabled: true,
      pdf_studio_enabled: true,
      image_studio_enabled: true,
      converter_enabled: true,
      antivirus_enabled: false,
      office_extensions: ['docx', 'xlsx', 'pptx', 'doc', 'xls', 'ppt', 'csv', 'pdf'],
    });

    const state = useCapabilitiesStore.getState();
    expect(state.officeEnabled).toBe(true);
    expect(state.officeReady).toBe(true);
    expect(state.officeStarting).toBe(false);
    expect(state.isOfficeExtension('informe.DOCX')).toBe(true);

    // Office files now route to office-studio (viewer & editor)
    expect(pluginRegistry.getViewer(makeNode({ name: 'informe.docx' }))?.id).toBe(
      OFFICE_STUDIO_PLUGIN_ID
    );
    expect(pluginRegistry.getEditor(makeNode({ name: 'informe.docx' }))?.id).toBe(
      OFFICE_STUDIO_PLUGIN_ID
    );
    expect(
      pluginRegistry.getViewer(makeNode({ name: 'datos.csv', mime_type: 'text/csv' }))?.id
    ).toBe(OFFICE_STUDIO_PLUGIN_ID);

    // Defense in depth: PDF Studio/Viewer ALWAYS stay primary for .pdf even if server listed 'pdf'
    const pdfNode = makeNode({ name: 'contract.pdf', mime_type: 'application/pdf' });
    expect(pluginRegistry.getViewer(pdfNode)?.id).toBe('pdf-viewer');
    expect(pluginRegistry.getEditor(pdfNode)?.id).toBe('pdf-studio');
  });

  it('degrades gracefully when capabilities endpoint fails', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('Network down'));
    const res = await useCapabilitiesStore.getState().fetchCapabilities();
    expect(res).toBeNull();

    const state = useCapabilitiesStore.getState();
    expect(state.loaded).toBe(true);
    expect(state.officeEnabled).toBe(false);
    expect(state.markdownEditorEnabled).toBe(true);
    expect(pluginRegistry.getViewer(makeNode({ name: 'doc.docx' }))?.id).toBe(
      OFFICE_FALLBACK_PLUGIN_ID
    );
  });

  it('correctly classifies legacy and template-eligible extensions', () => {
    expect(isLegacyOfficeFile('old.doc')).toBe(true);
    expect(isLegacyOfficeFile('old.XLS')).toBe(true);
    expect(isLegacyOfficeFile('old.ppt')).toBe(true);
    expect(isLegacyOfficeFile('modern.docx')).toBe(false);

    expect(isTemplateEligibleFile('memo.docx')).toBe(true);
    expect(isTemplateEligibleFile('budget.xlsx')).toBe(true);
    expect(isTemplateEligibleFile('deck.pptx')).toBe(true);
    expect(isTemplateEligibleFile('old.doc')).toBe(false);
    expect(isTemplateEligibleFile('notes.md')).toBe(false);

    expect(isKnownOfficeExtension('file.docx')).toBe(true);
    expect(isKnownOfficeExtension('file.pdf')).toBe(false);
  });

  it('generates collision-safe filenames and preserves extensions', () => {
    expect(makeCollisionSafeFilename('Documento sin título', '.docx', [])).toBe(
      'Documento sin título.docx'
    );
    expect(
      makeCollisionSafeFilename('Documento sin título', '.docx', [
        'documento sin título.docx',
        'Documento sin título (2).docx',
      ])
    ).toBe('Documento sin título (3).docx');
    expect(ensureDocExtension('Informe', '.docx')).toBe('Informe.docx');
    expect(ensureDocExtension('Informe.DOCX', '.docx')).toBe('Informe.DOCX');
  });

  it('preserves safeWebViewer for svg/html/xml while enabling raw source editing in CodeMirror', () => {
    const svg = makeNode({ name: 'icon.svg', mime_type: 'image/svg+xml' });
    const html = makeNode({ name: 'page.html', mime_type: 'text/html' });
    const xml = makeNode({ name: 'data.xml', mime_type: 'application/xml' });

    expect(pluginRegistry.getViewer(svg)?.id).toBe('safe-web-viewer');
    expect(pluginRegistry.getViewer(html)?.id).toBe('safe-web-viewer');
    expect(pluginRegistry.getViewer(xml)?.id).toBe('safe-web-viewer');

    expect(pluginRegistry.getEditor(svg)?.id).toBe(NATIVE_TEXT_EDITOR_PLUGIN_ID);
    expect(pluginRegistry.getEditor(html)?.id).toBe(NATIVE_TEXT_EDITOR_PLUGIN_ID);
    expect(pluginRegistry.getEditor(xml)?.id).toBe(NATIVE_TEXT_EDITOR_PLUGIN_ID);
  });

  it('tracks co-editor presence and save lifecycle in officeStore', () => {
    const store = useOfficeStore.getState();
    store.setActiveEditors('node-1', [
      { user_id: 'u1', name: 'Ana García', email: 'ana@example.com' },
    ]);
    expect(useOfficeStore.getState().activeEditorsByNode['node-1']).toHaveLength(1);
    expect(useOfficeStore.getState().saveStateByNode['node-1']?.status).toBe('editing');

    store.markSaved('node-1', 'ver-2', '2026-12-19T12:00:00Z', 2);
    expect(useOfficeStore.getState().saveStateByNode['node-1']?.status).toBe('saved');
    expect(useOfficeStore.getState().saveStateByNode['node-1']?.lastVersionId).toBe('ver-2');
    expect(useOfficeStore.getState().saveStateByNode['node-1']?.lastVersionNumber).toBe(2);

    store.setSaveStatus('node-1', 'saving');
    store.resetTransientSaveState('node-1');
    expect(useOfficeStore.getState().saveStateByNode['node-1']?.status).toBe('idle');
    expect(useOfficeStore.getState().saveStateByNode['node-1']?.lastVersionNumber).toBe(2);

    store.markSaveError('node-1', 'Fallo de red');
    expect(useOfficeStore.getState().saveStateByNode['node-1']?.status).toBe('error');
    expect(useOfficeStore.getState().saveStateByNode['node-1']?.error).toBe('Fallo de red');
    store.resetTransientSaveState('node-1');
    expect(useOfficeStore.getState().saveStateByNode['node-1']?.status).toBe('idle');

    store.clearNode('node-1');
    expect(useOfficeStore.getState().activeEditorsByNode['node-1']).toBeUndefined();
  });
});
