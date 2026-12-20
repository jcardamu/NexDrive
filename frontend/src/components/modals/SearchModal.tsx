import React, { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Loader2, Search, X } from 'lucide-react';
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

export const SearchModal: React.FC<SearchModalProps> = ({
  open,
  onOpenChange,
  onSelectNode,
}) => {
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [typeFilter, setTypeFilter] = useState<SearchFileType>('all');
  const [spaceId, setSpaceId] = useState('');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(query.trim()), 300);
    return () => window.clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    if (!open) {
      setQuery('');
      setDebouncedQuery('');
      setTypeFilter('all');
      setSpaceId('');
      setFromDate('');
      setToDate('');
    }
  }, [open]);

  const spacesQuery = useQuery({
    queryKey: ['spaces'],
    queryFn: () => api.listSpaces(),
    enabled: open,
  });

  const hasFilters =
    Boolean(debouncedQuery) ||
    typeFilter !== 'all' ||
    Boolean(spaceId) ||
    Boolean(fromDate) ||
    Boolean(toDate);

  const searchQuery = useQuery({
    queryKey: ['search', debouncedQuery, typeFilter, spaceId, fromDate, toDate],
    queryFn: ({ signal }) => {
      const sp = new URLSearchParams();
      if (debouncedQuery) sp.set('q', debouncedQuery);
      if (typeFilter) sp.set('type', typeFilter);
      if (spaceId) sp.set('space_id', spaceId);
      if (fromDate) sp.set('from', new Date(fromDate).toISOString());
      if (toDate) sp.set('to', new Date(`${toDate}T23:59:59`).toISOString());
      sp.set('limit', '40');
      return apiRequest<NodeListResponse>(`/search?${sp.toString()}`, { signal });
    },
    enabled: open && hasFilters,
  });

  const results = searchQuery.data?.items ?? [];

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
              className="p-1 rounded hover:bg-accent text-muted-foreground"
            >
              <X className="w-4 h-4" />
            </button>
          )}
          <kbd className="hidden sm:inline-flex text-[11px] px-1.5 py-0.5 rounded border bg-muted text-muted-foreground">
            ESC
          </kbd>
        </div>

        {/* Filter bar */}
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <select
            value={typeFilter}
            onChange={(e) => setTypeFilter(e.target.value as SearchFileType)}
            className="rounded-lg border bg-background px-2.5 py-1.5"
          >
            <option value="all">Todos los tipos</option>
            <option value="folder">Carpetas</option>
            <option value="image">Imágenes</option>
            <option value="video">Vídeos</option>
            <option value="audio">Audio</option>
            <option value="document">Documentos</option>
            <option value="code">Código</option>
            <option value="archive">Comprimidos</option>
          </select>

          <select
            value={spaceId}
            onChange={(e) => setSpaceId(e.target.value)}
            className="rounded-lg border bg-background px-2.5 py-1.5"
          >
            <option value="">Todos los espacios</option>
            {(spacesQuery.data?.items ?? []).map((sp) => (
              <option key={sp.id} value={sp.id}>
                {sp.type === 'personal' ? 'Mi Unidad' : sp.name}
              </option>
            ))}
          </select>

          <input
            type="date"
            value={fromDate}
            onChange={(e) => setFromDate(e.target.value)}
            title="Desde fecha"
            className="rounded-lg border bg-background px-2 py-1"
          />
          <input
            type="date"
            value={toDate}
            onChange={(e) => setToDate(e.target.value)}
            title="Hasta fecha"
            className="rounded-lg border bg-background px-2 py-1"
          />
        </div>

        {/* Results */}
        <div className="max-h-[55vh] overflow-y-auto divide-y rounded-xl border bg-muted/10">
          {!hasFilters ? (
            <div className="py-12 text-center text-xs text-muted-foreground">
              Escribe un término o selecciona un filtro para buscar en tus archivos y espacios.
            </div>
          ) : searchQuery.isLoading ? (
            <div className="py-12 flex items-center justify-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="w-4 h-4 animate-spin" /> Buscando...
            </div>
          ) : results.length === 0 ? (
            <div className="py-12 text-center text-xs text-muted-foreground">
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
                        ? node.breadcrumbs.map((b) => b.name).join(' / ')
                        : 'Raíz'}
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
