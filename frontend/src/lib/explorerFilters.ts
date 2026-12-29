import { getFileCategory } from '@/lib/format';
import type { DriveNode } from '@/types/api';

export type FilterCategory =
  | 'folder'
  | 'image'
  | 'pdf'
  | 'document'
  | 'code'
  | 'video'
  | 'audio'
  | 'archive';

export type FilterDatePreset = 'any' | 'today' | '7d' | '30d' | 'year';
export type FilterSizePreset = 'any' | 'lt1m' | '1m_10m' | '10m_100m' | 'gt100m';

export interface ExplorerFilterState {
  text: string;
  types: FilterCategory[];
  datePreset: FilterDatePreset;
  sizePreset: FilterSizePreset;
  tagIds: string[];
  starredOnly: boolean;
}

export const EMPTY_EXPLORER_FILTERS: ExplorerFilterState = {
  text: '',
  types: [],
  datePreset: 'any',
  sizePreset: 'any',
  tagIds: [],
  starredOnly: false,
};

export const FILTER_CATEGORY_META: Array<{
  id: FilterCategory;
  label: string;
  shortLabel: string;
  colorClass: string;
}> = [
  { id: 'folder', label: 'Carpetas', shortLabel: 'Carpetas', colorClass: 'text-amber-500' },
  { id: 'image', label: 'Imágenes', shortLabel: 'Imágenes', colorClass: 'text-rose-500' },
  { id: 'pdf', label: 'PDFs', shortLabel: 'PDFs', colorClass: 'text-red-500' },
  { id: 'document', label: 'Documentos', shortLabel: 'Documentos', colorClass: 'text-blue-500' },
  { id: 'code', label: 'Código y texto', shortLabel: 'Código', colorClass: 'text-sky-500' },
  { id: 'video', label: 'Vídeos', shortLabel: 'Vídeos', colorClass: 'text-purple-500' },
  { id: 'audio', label: 'Audio', shortLabel: 'Audio', colorClass: 'text-emerald-500' },
  { id: 'archive', label: 'Comprimidos', shortLabel: 'ZIP/Comprimidos', colorClass: 'text-orange-500' },
];

export const DATE_PRESET_OPTIONS: Array<{ id: FilterDatePreset; label: string; shortLabel: string }> = [
  { id: 'any', label: 'Cualquier fecha', shortLabel: 'Modificado' },
  { id: 'today', label: 'Hoy', shortLabel: 'Hoy' },
  { id: '7d', label: 'Últimos 7 días', shortLabel: 'Últimos 7 días' },
  { id: '30d', label: 'Últimos 30 días', shortLabel: 'Últimos 30 días' },
  { id: 'year', label: 'Este año', shortLabel: 'Este año' },
];

export const SIZE_PRESET_OPTIONS: Array<{ id: FilterSizePreset; label: string; shortLabel: string }> = [
  { id: 'any', label: 'Cualquier tamaño', shortLabel: 'Tamaño' },
  { id: 'lt1m', label: 'Menos de 1 MB', shortLabel: '< 1 MB' },
  { id: '1m_10m', label: 'De 1 a 10 MB', shortLabel: '1–10 MB' },
  { id: '10m_100m', label: 'De 10 a 100 MB', shortLabel: '10–100 MB' },
  { id: 'gt100m', label: 'Más de 100 MB', shortLabel: '> 100 MB' },
];

const MB = 1024 * 1024;

export function normalizeFilterText(value: string): string {
  return value
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
}

export function getNodeFilterCategory(
  node: Pick<DriveNode, 'mime_type' | 'name' | 'is_folder'>
): FilterCategory | null {
  if (node.is_folder) return 'folder';
  const cat = getFileCategory(node.mime_type, node.name, node.is_folder);
  switch (cat) {
    case 'folder':
      return 'folder';
    case 'image':
      return 'image';
    case 'pdf':
      return 'pdf';
    case 'document':
      return 'document';
    case 'markdown':
    case 'code':
      return 'code';
    case 'video':
      return 'video';
    case 'audio':
      return 'audio';
    case 'archive':
      return 'archive';
    default:
      return null;
  }
}

export function countByCategory(nodes: DriveNode[]): Record<FilterCategory, number> {
  const counts: Record<FilterCategory, number> = {
    folder: 0,
    image: 0,
    pdf: 0,
    document: 0,
    code: 0,
    video: 0,
    audio: 0,
    archive: 0,
  };
  for (const node of nodes) {
    const cat = getNodeFilterCategory(node);
    if (cat) counts[cat] += 1;
  }
  return counts;
}

export function hasActiveExplorerFilters(
  state: ExplorerFilterState,
  activeTagId?: string | null
): boolean {
  return Boolean(
    state.text.trim() ||
      state.types.length > 0 ||
      state.datePreset !== 'any' ||
      state.sizePreset !== 'any' ||
      state.tagIds.length > 0 ||
      state.starredOnly ||
      activeTagId
  );
}

export function getDatePresetStartMs(preset: FilterDatePreset, nowMs: number = Date.now()): number | null {
  if (preset === 'any') return null;
  const now = new Date(nowMs);
  switch (preset) {
    case 'today':
      return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    case '7d':
      return nowMs - 7 * 24 * 60 * 60 * 1000;
    case '30d':
      return nowMs - 30 * 24 * 60 * 60 * 1000;
    case 'year':
      return new Date(now.getFullYear(), 0, 1).getTime();
    default:
      return null;
  }
}

export function matchesSizePreset(sizeBytes: number, isFolder: boolean, preset: FilterSizePreset): boolean {
  if (preset === 'any') return true;
  if (isFolder) return false;
  switch (preset) {
    case 'lt1m':
      return sizeBytes < MB;
    case '1m_10m':
      return sizeBytes >= MB && sizeBytes < 10 * MB;
    case '10m_100m':
      return sizeBytes >= 10 * MB && sizeBytes < 100 * MB;
    case 'gt100m':
      return sizeBytes >= 100 * MB;
    default:
      return true;
  }
}

export function matchesExplorerFilters(
  node: DriveNode,
  state: ExplorerFilterState,
  activeTagId?: string | null,
  nowMs: number = Date.now()
): boolean {
  if (activeTagId && !(node.tags ?? []).some((t) => t.id === activeTagId)) {
    return false;
  }

  if (state.tagIds.length > 0) {
    const nodeTagIds = new Set((node.tags ?? []).map((t) => t.id));
    if (!state.tagIds.some((id) => nodeTagIds.has(id))) {
      return false;
    }
  }

  if (state.starredOnly && !node.is_starred) {
    return false;
  }

  if (state.types.length > 0) {
    const cat = getNodeFilterCategory(node);
    if (!cat || !state.types.includes(cat)) {
      return false;
    }
  }

  if (!matchesSizePreset(node.size_bytes, node.is_folder, state.sizePreset)) {
    return false;
  }

  const startMs = getDatePresetStartMs(state.datePreset, nowMs);
  if (startMs !== null) {
    const updatedMs = Date.parse(node.updated_at);
    if (!Number.isFinite(updatedMs) || updatedMs < startMs) {
      return false;
    }
  }

  const normQ = normalizeFilterText(state.text);
  if (normQ) {
    const tokens = normQ.split(/\s+/).filter(Boolean);
    const haystack = normalizeFilterText(`${node.name} ${node.parent_path ?? ''}`);
    for (const tok of tokens) {
      if (!haystack.includes(tok)) {
        return false;
      }
    }
  }

  return true;
}
