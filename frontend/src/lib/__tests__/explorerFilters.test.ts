import { describe, expect, it } from 'vitest';
import {
  countByCategory,
  EMPTY_EXPLORER_FILTERS,
  getNodeFilterCategory,
  hasActiveExplorerFilters,
  matchesExplorerFilters,
  type ExplorerFilterState,
} from '@/lib/explorerFilters';
import type { DriveNode } from '@/types/api';

function makeNode(overrides: Partial<DriveNode> = {}): DriveNode {
  return {
    id: overrides.id ?? 'n1',
    space_id: 'sp1',
    parent_id: null,
    name: 'archivo.txt',
    is_folder: false,
    mime_type: 'text/plain',
    size_bytes: 1024,
    sha256: null,
    current_version_id: null,
    thumbnail_status: 'none',
    is_starred: false,
    created_at: '2026-12-20T10:00:00Z',
    updated_at: '2026-12-29T10:00:00Z',
    ...overrides,
  };
}

const NOW = Date.parse('2026-12-29T15:00:00Z');
const MB = 1024 * 1024;

describe('explorerFilters', () => {
  it('detects node categories accurately including pdf, code/markdown, document and folder', () => {
    expect(getNodeFilterCategory(makeNode({ is_folder: true, mime_type: 'inode/directory', name: 'Fotos' }))).toBe('folder');
    expect(getNodeFilterCategory(makeNode({ name: 'contrato.pdf', mime_type: 'application/pdf' }))).toBe('pdf');
    expect(getNodeFilterCategory(makeNode({ name: 'foto.png', mime_type: 'image/png' }))).toBe('image');
    expect(getNodeFilterCategory(makeNode({ name: 'informe.docx', mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }))).toBe('document');
    expect(getNodeFilterCategory(makeNode({ name: 'README.md', mime_type: 'text/markdown' }))).toBe('code');
    expect(getNodeFilterCategory(makeNode({ name: 'clip.mp4', mime_type: 'video/mp4' }))).toBe('video');
    expect(getNodeFilterCategory(makeNode({ name: 'nota.mp3', mime_type: 'audio/mpeg' }))).toBe('audio');
    expect(getNodeFilterCategory(makeNode({ name: 'backup.zip', mime_type: 'application/zip' }))).toBe('archive');
  });

  it('counts nodes by category for dropdown badges', () => {
    const counts = countByCategory([
      makeNode({ id: '1', is_folder: true, name: 'Carpeta', mime_type: 'inode/directory' }),
      makeNode({ id: '2', name: 'a.pdf', mime_type: 'application/pdf' }),
      makeNode({ id: '3', name: 'b.pdf', mime_type: 'application/pdf' }),
      makeNode({ id: '4', name: 'c.png', mime_type: 'image/png' }),
      makeNode({ id: '5', name: 'd.md', mime_type: 'text/markdown' }),
    ]);
    expect(counts.folder).toBe(1);
    expect(counts.pdf).toBe(2);
    expect(counts.image).toBe(1);
    expect(counts.code).toBe(1);
    expect(counts.video).toBe(0);
  });

  it('matches accent-insensitive plain text across name and parent path', () => {
    const n = makeNode({ name: 'Guía-NexDrive.md', parent_path: 'Mi Unidad / Documentación' });
    const f1: ExplorerFilterState = { ...EMPTY_EXPLORER_FILTERS, text: 'guia' };
    const f2: ExplorerFilterState = { ...EMPTY_EXPLORER_FILTERS, text: 'documentacion' };
    const f3: ExplorerFilterState = { ...EMPTY_EXPLORER_FILTERS, text: 'guia facturacion' };
    expect(matchesExplorerFilters(n, f1, null, NOW)).toBe(true);
    expect(matchesExplorerFilters(n, f2, null, NOW)).toBe(true);
    expect(matchesExplorerFilters(n, f3, null, NOW)).toBe(false);
  });

  it('supports multi-select types with OR semantics', () => {
    const pdf = makeNode({ name: 'a.pdf', mime_type: 'application/pdf' });
    const img = makeNode({ name: 'b.png', mime_type: 'image/png' });
    const zip = makeNode({ name: 'c.zip', mime_type: 'application/zip' });
    const f: ExplorerFilterState = { ...EMPTY_EXPLORER_FILTERS, types: ['pdf', 'image'] };
    expect(matchesExplorerFilters(pdf, f, null, NOW)).toBe(true);
    expect(matchesExplorerFilters(img, f, null, NOW)).toBe(true);
    expect(matchesExplorerFilters(zip, f, null, NOW)).toBe(false);
  });

  it('filters size buckets and excludes folders when size preset is active', () => {
    const folder = makeNode({ is_folder: true, name: 'Folder', size_bytes: 0 });
    const tiny = makeNode({ name: 'tiny.txt', size_bytes: 500 });
    const mid = makeNode({ name: 'mid.bin', size_bytes: 5 * MB });
    const big = makeNode({ name: 'big.mp4', size_bytes: 25 * MB });
    const huge = makeNode({ name: 'huge.iso', size_bytes: 150 * MB });

    expect(matchesExplorerFilters(folder, { ...EMPTY_EXPLORER_FILTERS, sizePreset: 'lt1m' }, null, NOW)).toBe(false);
    expect(matchesExplorerFilters(tiny, { ...EMPTY_EXPLORER_FILTERS, sizePreset: 'lt1m' }, null, NOW)).toBe(true);
    expect(matchesExplorerFilters(mid, { ...EMPTY_EXPLORER_FILTERS, sizePreset: '1m_10m' }, null, NOW)).toBe(true);
    expect(matchesExplorerFilters(big, { ...EMPTY_EXPLORER_FILTERS, sizePreset: '10m_100m' }, null, NOW)).toBe(true);
    expect(matchesExplorerFilters(huge, { ...EMPTY_EXPLORER_FILTERS, sizePreset: 'gt100m' }, null, NOW)).toBe(true);
  });

  it('filters date presets accurately', () => {
    const todayNode = makeNode({ updated_at: '2026-12-29T11:00:00Z' });
    const fiveDaysAgo = makeNode({ updated_at: '2026-12-24T10:00:00Z' });
    const twentyDaysAgo = makeNode({ updated_at: '2026-12-09T10:00:00Z' });
    const lastYear = makeNode({ updated_at: '2025-11-10T10:00:00Z' });

    expect(matchesExplorerFilters(todayNode, { ...EMPTY_EXPLORER_FILTERS, datePreset: 'today' }, null, NOW)).toBe(true);
    expect(matchesExplorerFilters(fiveDaysAgo, { ...EMPTY_EXPLORER_FILTERS, datePreset: 'today' }, null, NOW)).toBe(false);
    expect(matchesExplorerFilters(fiveDaysAgo, { ...EMPTY_EXPLORER_FILTERS, datePreset: '7d' }, null, NOW)).toBe(true);
    expect(matchesExplorerFilters(twentyDaysAgo, { ...EMPTY_EXPLORER_FILTERS, datePreset: '7d' }, null, NOW)).toBe(false);
    expect(matchesExplorerFilters(twentyDaysAgo, { ...EMPTY_EXPLORER_FILTERS, datePreset: '30d' }, null, NOW)).toBe(true);
    expect(matchesExplorerFilters(lastYear, { ...EMPTY_EXPLORER_FILTERS, datePreset: 'year' }, null, NOW)).toBe(false);
  });

  it('filters starred and tags including sidebar activeTagId', () => {
    const taggedStar = makeNode({
      is_starred: true,
      tags: [{ id: 't1', user_id: 'u1', name: 'Urgente', color: '#ef4444', created_at: '2026-12-29T00:00:00Z' }],
    });
    const untagged = makeNode({ is_starred: false, tags: [] });

    expect(matchesExplorerFilters(taggedStar, { ...EMPTY_EXPLORER_FILTERS, starredOnly: true }, null, NOW)).toBe(true);
    expect(matchesExplorerFilters(untagged, { ...EMPTY_EXPLORER_FILTERS, starredOnly: true }, null, NOW)).toBe(false);
    expect(matchesExplorerFilters(taggedStar, { ...EMPTY_EXPLORER_FILTERS, tagIds: ['t1', 't2'] }, null, NOW)).toBe(true);
    expect(matchesExplorerFilters(taggedStar, EMPTY_EXPLORER_FILTERS, 't2', NOW)).toBe(false);
    expect(hasActiveExplorerFilters(EMPTY_EXPLORER_FILTERS, null)).toBe(false);
    expect(hasActiveExplorerFilters({ ...EMPTY_EXPLORER_FILTERS, starredOnly: true }, null)).toBe(true);
  });
});
