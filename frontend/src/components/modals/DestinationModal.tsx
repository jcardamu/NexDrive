import React, { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronRight, Folder, HardDrive, Loader2, Users } from 'lucide-react';
import { api } from '@/api/client';
import { Dialog } from '@/components/ui/Dialog';
import type { BreadcrumbItem, DriveNode } from '@/types/api';

interface DestinationModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  mode: 'move' | 'copy';
  excludedNodeIds: string[];
  initialSpaceId?: string;
  onConfirm: (targetSpaceId: string, targetParentId: string | null) => Promise<void>;
}

export const DestinationModal: React.FC<DestinationModalProps> = ({
  open,
  onOpenChange,
  mode,
  excludedNodeIds,
  initialSpaceId,
  onConfirm,
}) => {
  const [selectedSpaceId, setSelectedSpaceId] = useState<string>('');
  const [currentFolderId, setCurrentFolderId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const spacesQuery = useQuery({
    queryKey: ['spaces'],
    queryFn: () => api.listSpaces(),
    enabled: open,
  });

  useEffect(() => {
    if (!open) return;
    setCurrentFolderId(null);
    if (initialSpaceId) {
      setSelectedSpaceId(initialSpaceId);
    } else if (spacesQuery.data?.items.length) {
      const personal = spacesQuery.data.items.find((s) => s.type === 'personal');
      setSelectedSpaceId(personal?.id ?? spacesQuery.data.items[0].id);
    }
  }, [open, initialSpaceId, spacesQuery.data]);

  const nodesQuery = useQuery({
    queryKey: ['nodes', 'picker', selectedSpaceId, currentFolderId],
    queryFn: () =>
      api.listNodes({
        space_id: selectedSpaceId,
        parent_id: currentFolderId ?? undefined,
        view: 'files',
        sort: 'name',
        order: 'asc',
        limit: 200,
      }),
    enabled: open && Boolean(selectedSpaceId),
  });

  const folders: DriveNode[] = (nodesQuery.data?.items ?? []).filter(
    (n) => n.is_folder && !excludedNodeIds.includes(n.id)
  );
  const breadcrumbs: BreadcrumbItem[] = nodesQuery.data?.breadcrumbs ?? [];
  const spaces = spacesQuery.data?.items ?? [];
  const activeSpace = spaces.find((s) => s.id === selectedSpaceId);

  const handleConfirm = async () => {
    if (!selectedSpaceId) return;
    setSubmitting(true);
    try {
      await onConfirm(selectedSpaceId, currentFolderId);
      onOpenChange(false);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={mode === 'move' ? 'Mover elementos a...' : 'Copiar elementos a...'}
      maxWidthClass="max-w-xl"
    >
      <div className="space-y-4">
        {/* Space selector */}
        <div className="flex flex-wrap gap-1.5">
          {spaces.map((sp) => (
            <button
              key={sp.id}
              type="button"
              onClick={() => {
                setSelectedSpaceId(sp.id);
                setCurrentFolderId(null);
              }}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors ${
                sp.id === selectedSpaceId
                  ? 'bg-primary text-primary-foreground border-primary'
                  : 'hover:bg-accent'
              }`}
            >
              {sp.type === 'personal' ? (
                <HardDrive className="w-3.5 h-3.5" />
              ) : (
                <Users className="w-3.5 h-3.5" />
              )}
              {sp.type === 'personal' ? 'Mi Unidad' : sp.name}
            </button>
          ))}
        </div>

        {/* Breadcrumbs */}
        <div className="flex items-center gap-1 text-xs text-muted-foreground overflow-x-auto pb-1">
          <button
            type="button"
            onClick={() => setCurrentFolderId(null)}
            className="hover:text-foreground font-medium shrink-0"
          >
            {activeSpace?.type === 'personal' ? 'Mi Unidad' : activeSpace?.name || 'Raíz'}
          </button>
          {breadcrumbs.map((b) => (
            <React.Fragment key={b.id}>
              <ChevronRight className="w-3.5 h-3.5 shrink-0" />
              <button
                type="button"
                onClick={() => setCurrentFolderId(b.id)}
                className="hover:text-foreground font-medium truncate max-w-[140px]"
              >
                {b.name}
              </button>
            </React.Fragment>
          ))}
        </div>

        {/* Folder list */}
        <div className="border rounded-xl h-64 overflow-y-auto divide-y bg-muted/20">
          {nodesQuery.isLoading ? (
            <div className="flex items-center justify-center h-full text-xs text-muted-foreground gap-2">
              <Loader2 className="w-4 h-4 animate-spin" />
              Cargando carpetas...
            </div>
          ) : folders.length === 0 ? (
            <div className="flex items-center justify-center h-full text-xs text-muted-foreground">
              No hay subcarpetas aquí
            </div>
          ) : (
            folders.map((folder) => (
              <button
                key={folder.id}
                type="button"
                onClick={() => setCurrentFolderId(folder.id)}
                className="w-full flex items-center justify-between px-3.5 py-2.5 text-sm hover:bg-accent transition-colors text-left"
              >
                <span className="flex items-center gap-2.5 min-w-0">
                  <Folder className="w-4 h-4 text-amber-500 fill-amber-500/20 shrink-0" />
                  <span className="truncate">{folder.name}</span>
                </span>
                <ChevronRight className="w-4 h-4 text-muted-foreground shrink-0" />
              </button>
            ))
          )}
        </div>

        <div className="flex items-center justify-between gap-2 pt-1">
          <p className="text-xs text-muted-foreground truncate">
            Destino:{' '}
            <span className="font-medium text-foreground">
              {breadcrumbs.length > 0
                ? breadcrumbs[breadcrumbs.length - 1].name
                : activeSpace?.type === 'personal'
                ? 'Mi Unidad (raíz)'
                : `${activeSpace?.name ?? ''} (raíz)`}
            </span>
          </p>
          <div className="flex gap-2 shrink-0">
            <button
              type="button"
              onClick={() => onOpenChange(false)}
              className="px-4 py-2 rounded-xl border text-sm font-medium hover:bg-accent"
            >
              Cancelar
            </button>
            <button
              type="button"
              disabled={!selectedSpaceId || submitting}
              onClick={handleConfirm}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-primary text-primary-foreground text-sm font-medium disabled:opacity-50"
            >
              {submitting && <Loader2 className="w-4 h-4 animate-spin" />}
              {mode === 'move' ? 'Mover aquí' : 'Copiar aquí'}
            </button>
          </div>
        </div>
      </div>
    </Dialog>
  );
};
