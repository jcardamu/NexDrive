import React from 'react';
import { describe, expect, it, beforeEach } from 'vitest';
import { PluginRegistry } from '../registry';
import { registerBuiltinPlugins, pluginRegistry } from '../index';
import type { DriveNode, FilePlugin, PluginViewerProps } from '../types';

const DummyViewer: React.FC<PluginViewerProps> = () => null;

function makeNode(overrides: Partial<DriveNode> = {}): DriveNode {
  return {
    id: '00000000-0000-0000-0000-000000000001',
    space_id: '00000000-0000-0000-0000-000000000002',
    parent_id: null,
    name: 'example.txt',
    is_folder: false,
    mime_type: 'text/plain',
    size_bytes: 128,
    thumbnail_status: 'none',
    created_at: '2026-12-18T00:00:00Z',
    updated_at: '2026-12-18T00:00:00Z',
    ...overrides,
  };
}

describe('PluginRegistry', () => {
  let registry: PluginRegistry;

  beforeEach(() => {
    registry = new PluginRegistry();
  });

  it('matches exact MIME types, wildcards, and */* fallback', () => {
    const imgPlugin: FilePlugin = {
      id: 'img',
      name: 'Image',
      mimeTypes: ['image/*'],
      priority: 50,
      Viewer: DummyViewer,
    };
    const pdfPlugin: FilePlugin = {
      id: 'pdf',
      name: 'PDF',
      mimeTypes: ['application/pdf'],
      priority: 60,
      Viewer: DummyViewer,
    };
    const fallback: FilePlugin = {
      id: 'fallback',
      name: 'Fallback',
      mimeTypes: ['*/*'],
      priority: -100,
      Viewer: DummyViewer,
    };

    registry.register(fallback);
    registry.register(imgPlugin);
    registry.register(pdfPlugin);

    expect(registry.getDefaultViewer('image/png', 'photo.png')?.id).toBe('img');
    expect(registry.getDefaultViewer('image/webp; charset=binary', 'pic.webp')?.id).toBe('img');
    expect(registry.getDefaultViewer('application/pdf', 'doc.pdf')?.id).toBe('pdf');
    expect(registry.getDefaultViewer('application/octet-stream', 'archive.bin')?.id).toBe('fallback');
  });

  it('selects highest priority plugin when multiple match', () => {
    registry.register({
      id: 'low-md',
      name: 'Low',
      mimePatterns: ['text/*'],
      priority: 10,
      component: DummyViewer,
    });
    registry.register({
      id: 'high-md',
      name: 'High',
      mimePatterns: ['text/markdown'],
      extensions: ['.md'],
      priority: 90,
      component: DummyViewer,
    });

    const viewers = registry.getViewersForMime('text/markdown', 'README.md');
    expect(viewers.map((v) => v.id)).toEqual(['high-md', 'low-md']);
    expect(registry.getDefaultViewer('text/markdown', 'README.md')?.id).toBe('high-md');
  });

  it('matches by extension fallback when MIME is application/octet-stream', () => {
    registry.register({
      id: 'code',
      name: 'Code',
      mimeTypes: ['text/*'],
      extensions: ['.ts', '.go'],
      priority: 70,
      Viewer: DummyViewer,
    });

    const goNode = makeNode({ name: 'main.go', mime_type: 'application/octet-stream' });
    expect(registry.getViewer(goNode)?.id).toBe('code');
  });

  it('never matches folders for viewers or actions', () => {
    registry.register({
      id: 'all',
      name: 'All',
      mimeTypes: ['*/*'],
      priority: 10,
      Viewer: DummyViewer,
      actions: [{ id: 'act', label: 'Act', onExecute: () => {} }],
    });

    const folder = makeNode({ is_folder: true, mime_type: 'inode/directory', name: 'Docs' });
    expect(registry.getViewer(folder)).toBeUndefined();
    expect(registry.getActions(folder, true)).toHaveLength(0);
  });

  it('filters actions by requiresWrite and isVisible', () => {
    registry.register({
      id: 'tools',
      name: 'Tools',
      mimeTypes: ['*/*'],
      actions: [
        { id: 'read-only', label: 'Copy hash', isVisible: (n) => Boolean(n.sha256), onExecute: () => {} },
        { id: 'write-only', label: 'Optimize', requiresWrite: true, onExecute: () => {} },
      ],
    });

    const nodeWithSha = makeNode({ sha256: 'abc123' });
    const nodeNoSha = makeNode({ sha256: null });

    expect(registry.getActions(nodeWithSha, false).map((a) => a.action.id)).toEqual(['read-only']);
    expect(registry.getActions(nodeWithSha, true).map((a) => a.action.id)).toEqual([
      'read-only',
      'write-only',
    ]);
    expect(registry.getActions(nodeNoSha, false)).toHaveLength(0);
  });

  it('registers all builtin viewers and routes svg/html/xhtml/xml to safe-web-viewer', () => {
    registerBuiltinPlugins();
    expect(pluginRegistry.getDefaultViewer('image/jpeg', 'a.jpg')?.id).toBe('image-viewer');
    expect(pluginRegistry.getDefaultViewer('application/pdf', 'a.pdf')?.id).toBe('pdf-viewer');
    expect(pluginRegistry.getDefaultViewer('video/mp4', 'a.mp4')?.id).toBe('media-viewer');
    expect(pluginRegistry.getDefaultViewer('audio/mpeg', 'a.mp3')?.id).toBe('media-viewer');
    expect(pluginRegistry.getDefaultViewer('application/json', 'a.json')?.id).toBe('code-text-viewer');
    expect(pluginRegistry.getDefaultViewer('application/octet-stream', 'a.bin')?.id).toBe('fallback-viewer');
    expect(pluginRegistry.getDefaultViewer('image/svg+xml', 'xss.svg')?.id).toBe('safe-web-viewer');
    expect(pluginRegistry.getDefaultViewer('text/html', 'page.html')?.id).toBe('safe-web-viewer');
    expect(pluginRegistry.getDefaultViewer('application/xhtml+xml', 'doc.xhtml')?.id).toBe('safe-web-viewer');
    expect(pluginRegistry.getDefaultViewer('application/xml', 'feed.xml')?.id).toBe('safe-web-viewer');
  });

  it('registers Phase 2 PDF Studio and Image Studio editors with write-gated actions', () => {
    registerBuiltinPlugins();
    const pdfNode = makeNode({ name: 'contract.pdf', mime_type: 'application/pdf' });
    const imgNode = makeNode({ name: 'photo.png', mime_type: 'image/png' });

    expect(pluginRegistry.getEditor(pdfNode)?.id).toBe('pdf-studio');
    expect(pluginRegistry.getEditor(imgNode)?.id).toBe('image-studio');

    // Viewer-only user does not get write-required edit actions
    expect(pluginRegistry.getActions(pdfNode, false).map((a) => a.action.id)).not.toContain('edit-pdf');
    expect(pluginRegistry.getActions(imgNode, false).map((a) => a.action.id)).not.toContain('edit-image');

    // Editor/manager gets edit actions
    expect(pluginRegistry.getActions(pdfNode, true).map((a) => a.action.id)).toContain('edit-pdf');
    expect(pluginRegistry.getActions(imgNode, true).map((a) => a.action.id)).toContain('edit-image');
  });
});
