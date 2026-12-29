import React, { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  FileArchive,
  FileAudio,
  FileCode2,
  FileImage,
  FileSpreadsheet,
  FileText,
  FileVideo,
  Folder,
  Loader2,
  Search,
  X,
} from 'lucide-react';
import { api, apiRequest } from '@/api/client';
import { formatBytes, formatRelativeDate } from '@/lib/format';
import { Dialog } from '@/components/ui/Dialog';
import { FileTypeIcon } from '@/components/ui/FileIcon';
import type { DriveNode, NodeListResponse, SearchFileType } from '@/types/api';

interface SearchModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelectNode: (node: DriveNode) => void;
}

const TYPE_PILLS: Array<{
  id: SearchFileType;
  label: string;
  icon?: React.FC<{ className?: string }>;
  colorClass?: string;
}> = [
  { id: 'all', label: 'Todos' },
  { id: 'folder', label: 'Carpetas', icon: Folder, colorClass: 'text-amber-500' },
  { id: 'image', label: 'Imágenes', icon: FileImage, colorClass: 'text-rose-500' },
  { id: 'pdf', label: 'PDFs', icon: FileText, colorClass: 'text-red-500' },
  { id: 'document', label: 'Documentos', icon: FileSpreadsheet, colorClass: 'text-blue-500' },
  { id: 'code', label: 'Código', icon: FileCode2, colorClass: 'text-sky-500' },
  { id: 'video', label: 'Vídeos', icon: FileVideo, colorClass: 'text-purple-500' },
  { id: 'audio', label: 'Audio', icon: FileAudio, colorClass: 'text-emerald-500' },
  { id: 'archive', label: 'ZIP', icon: FileArchive, colorClass: 'text-orange-500' },
];

type DateQuickPreset = 'any' | 'today' | '7d' | '30d' | 'year';

const DATE_QUICK_PILLS: Array<{ id: DateQuickPreset; label: string }> = [
  { id: 'today', label: 'Hoy' },
  { id: '7d', label: '7 días' },
  { id: '30d', label: '30 días' },
  { id: 'year', label: 'Este año' },
];

function computePresetFromIso(preset: DateQuickPreset): string {
  const now = new Date();
  switch (preset) {
    case 'today':
      return new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
    case '7d':
      return new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
    case '30d':
      return new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    case 'year':
      return new Date(now.getFullYear(), 0, 1).toISOString();
    default:
      return '';
  }
}

export const SearchModal: React.FC<SearchModalProps> = ({
  open,
  onOpenChange,
  onSelectNode,
}) => {
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [typeFilter, setTypeFilter] = useState<SearchFileType>('all');
  const [spaceId, setSpaceId] = useState('');
  const [tagId, setTagId] = useState('');
  const [datePreset, setDatePreset] = useState<DateQuickPreset>('any');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(query.trim()), 260);
    return () => window.clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    if (!open) {
      setQuery('');
      setDebouncedQuery('');
      setTypeFilter('all');
      setSpaceId('');
      setTagId('');
      setDatePreset('any');
      setFromDate('');
      setToDate('');
    }
  }, [open]);

  const spacesQuery = useQuery({
    queryKey: ['spaces'],
    queryFn: () => api.listSpaces(),
    enabled: open,
  });

  const tagsQuery = useQuery({
    queryKey: ['tags'],
    queryFn: () => api.listTags(),
    enabled: open,
  });

  const tags = tagsQuery.data?.items ?? [];

  const hasFilters =
    Boolean(debouncedQuery) ||
    typeFilter !== 'all' ||
    Boolean(spaceId) ||
    Boolean(tagId) ||
    datePreset !== 'any' ||
    Boolean(fromDate) ||
    Boolean(toDate);

  const searchQuery = useQuery({
    queryKey: ['search', debouncedQuery, typeFilter, spaceId, tagId, datePreset, fromDate, toDate],
    queryFn: ({ signal }) => {
      const sp = new URLSearchParams();
      if (debouncedQuery) sp.set('q', debouncedQuery);
      if (typeFilter && typeFilter !== 'all') sp.set('type', typeFilter);
      if (spaceId) sp.set('space_id', spaceId);
      if (tagId) sp.set('tag_id', tagId);
      if (fromDate) {
        sp.set('from', new Date(fromDate).toISOString());
      } else if (datePreset !== 'any') {
        sp.set('from', computePresetFromIso(datePreset));
      }
      if (toDate) sp.set('to', new Date(`${toDate}T23:59:59`).toISOString());
      sp.set('limit', '40');
      return apiRequest<NodeListResponse>(`/search?${sp.toString()}`, { signal });
    },
    enabled: open && hasFilters,
  });

  const results = searchQuery.data?.items ?? [];

  const clearFilters = () => {
    setQuery('');
    setDebouncedQuery('');
    setTypeFilter('all');
    setSpaceId('');
    setTagId('');
    setDatePreset('any');
    setFromDate('');
    setToDate('');
  };

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      maxWidthClass="max-w-2xl"
      hideClose
    >
      <div className="space-y-3">
        <div className="flex items-center gap-2 border-b pb-3">
          <Search className="w-5 h-5 text-muted-foreground shrink-0" />
          <input
            type="text"
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Buscar archivos, carpetas, código, documentos..."
            className="flex-1 bg-transparent text-sm focus:outline-none"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              aria-label="Borrar búsqueda"
              className="p-1 rounded hover:bg-accent text-muted-foreground"
            >
              <X className="w-4 h-4" />
            </button>
          )}
          <kbd className="hidden sm:inline-flex text-[11px] px-1.5 py-0.5 rounded border bg-muted text-muted-foreground">
            ESC
          </kbd>
        </div>

        {/* Visual type pills */}
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          {TYPE_PILLS.map((pill) => {
            const Icon = pill.icon;
            const active = typeFilter === pill.id;
            return (
              <button
                key={pill.id}
                type="button"
                onClick={() => setTypeFilter(pill.id)}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border font-medium transition-colors ${
                  active
                    ? 'bg-primary text-primary-foreground border-primary'
                    : 'bg-background hover:bg-accent text-foreground/85 border-border'
                }`}
              >
                {Icon && (
                  <Icon
                    className={`w-3.5 h-3.5 ${active ? 'text-primary-foreground' : pill.colorClass}`}
                  />
                )}
                <span>{pill.label}</span>
              </button>
            );
          })}
        </div>

        {/* Space, quick date presets & tags */}
        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          <select
            value={spaceId}
            onChange={(e) => setSpaceId(e.target.value)}
            className="rounded-lg border bg-background px-2.5 py-1 text-xs"
          >
            <option value="">Todos los espacios</option>
            {(spacesQuery.data?.items ?? []).map((sp) => (
              <option key={sp.id} value={sp.id}>
                {sp.type === 'personal' ? 'Mi Unidad' : sp.name}
              </option>
            ))}
          </select>

          {DATE_QUICK_PILLS.map((dp) => {
            const active = datePreset === dp.id && !fromDate;
            return (
              <button
                key={dp.id}
                type="button"
                onClick={() => {
                  setFromDate('');
                  setDatePreset(active ? 'any' : dp.id);
                }}
                className={`px-2 py-1 rounded-lg border font-medium transition-colors ${
                  active
                    ? 'bg-primary/15 border-primary/40 text-primary'
                    : 'bg-background hover:bg-accent text-muted-foreground hover:text-foreground'
                }`}
              >
                {dp.label}
              </button>
            );
          })}

          {hasFilters && (
            <button
              type="button"
              onClick={clearFilters}
              className="ml-auto px-2 py-1 rounded-lg text-destructive hover:bg-destructive/10 font-medium"
            >
              Limpiar
            </button>
          )}
        </div>

        {/* Tag pills */}
        {tags.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            <span className="text-muted-foreground mr-0.5">Etiquetas:</span>
            {tags.map((tag) => {
              const active = tagId === tag.id;
              return (
                <button
                  key={tag.id}
                  type="button"
                  onClick={() => setTagId(active ? '' : tag.id)}
                  className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full border font-medium transition-colors ${
                    active
                      ? 'bg-primary/15 border-primary/40 text-primary'
                      : 'bg-background hover:bg-accent text-foreground/80 border-border'
                  }`}
                >
                  <span
                    className="w-2 h-2 rounded-full"
                    style={{ backgroundColor: tag.color || '#2563eb' }}
                  />
                  {tag.name}
                </button>
              );
            })}
          </div>
        )}

        {/* Custom date range */}
        <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
          <span>Rango exacto:</span>
          <input
            type="date"
            value={fromDate}
            onChange={(e) => {
              setFromDate(e.target.value);
              if (e.target.value) setDatePreset('any');
            }}
            title="Desde fecha"
            className="rounded-lg border bg-background px-2 py-0.5 text-foreground"
          />
          <span>→</span>
          <input
            type="date"
            value={toDate}
            onChange={(e) => setToDate(e.target.value)}
            title="Hasta fecha"
            className="rounded-lg border bg-background px-2 py-0.5 text-foreground"
          />
        </div>

        {/* Results */}
        <div className="max-h-[48vh] overflow-y-auto divide-y rounded-xl border bg-muted/10">
          {!hasFilters ? (
            <div className="py-10 text-center text-xs text-muted-foreground">
              Escribe un término o pulsa un filtro (tipo, fecha o etiqueta) para buscar en tus archivos.
            </div>
          ) : searchQuery.isLoading ? (
            <div className="py-10 flex items-center justify-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="w-4 h-4 animate-spin" /> Buscando...
            </div>
          ) : results.length === 0 ? (
            <div className="py-10 text-center text-xs text-muted-foreground">
              No se encontraron elementos que coincidan con tu búsqueda.
            </div>
          ) : (
            results.map((node) => (
              <button
                key={node.id}
                type="button"
                onClick={() => {
                  onSelectNode(node);
                  onOpenChange(false);
                }}
                className="w-full flex items-center justify-between gap-3 px-4 py-2.5 text-left hover:bg-accent transition-colors"
              >
                <div className="flex items-center gap-3 min-w-0">
                  <FileTypeIcon node={node} />
                  <div className="min-w-0">
                    <p className="text-sm font-medium truncate">{node.name}</p>
                    <p className="text-[11px] text-muted-foreground truncate">
                      {node.breadcrumbs && node.breadcrumbs.length > 0
                        ? node.breadcrumbs
                            .map((b) => (b.name === 'My Drive' ? 'Mi Unidad' : b.name))
                            .join(' / ')
                        : 'Mi Unidad'}
                    </p>
                  </div>
                </div>
                <div className="text-right text-[11px] text-muted-foreground shrink-0">
                  <p>{node.is_folder ? 'Carpeta' : formatBytes(node.size_bytes)}</p>
                  <p>{formatRelativeDate(node.updated_at)}</p>
                </div>
              </button>
            ))
          )}
        </div>
      </div>
    </Dialog>
  );
};
