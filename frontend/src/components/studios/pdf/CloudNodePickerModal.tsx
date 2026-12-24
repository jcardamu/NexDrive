import React, { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronRight, FileText, Folder, HardDrive, Image as ImageIcon, Loader2, Users } from 'lucide-react';
import { api } from '@/api/client';
import { formatBytes } from '@/lib/format';
import { Dialog } from '@/components/ui/Dialog';
import type { BreadcrumbItem, DriveNode } from '@/types/api';

interface CloudNodePickerModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  acceptMimePrefix?: string; // e.g. "image/" or "application/pdf"
  acceptExtensions?: string[];
  initialSpaceId?: string;
  onSelect: (node: DriveNode) => Promise<void> | void;
}

export const CloudNodePickerModal: React.FC<CloudNodePickerModalProps> = ({
  open,
  onOpenChange,
  title,
  acceptMimePrefix,
  acceptExtensions,
  initialSpaceId,
  onSelect,
}) => {
  const [selectedSpaceId, setSelectedSpaceId] = useState('');
  const [currentFolderId, setCurrentFolderId] = useState<string | null>(null);
  const [selectingId, setSelectingId] = useState<string | null>(null);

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
    queryKey: ['nodes', 'cloud-picker', selectedSpaceId, currentFolderId],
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

  const matchesFilter = (n: DriveNode) => {
    if (n.is_folder) return true;
    const mime = (n.mime_type || '').toLowerCase();
    const name = n.name.toLowerCase();
    const mimeOk = acceptMimePrefix ? mime.startsWith(acceptMimePrefix.toLowerCase()) : false;
    const extOk = acceptExtensions
      ? acceptExtensions.some((ext) => name.endsWith(ext.toLowerCase()))
      : false;
    if (!acceptMimePrefix && !acceptExtensions) return true;
    return mimeOk || extOk;
  };

  const items = (nodesQuery.data?.items ?? []).filter(matchesFilter);
  const breadcrumbs: BreadcrumbItem[] = nodesQuery.data?.breadcrumbs ?? [];
  const spaces = spacesQuery.data?.items ?? [];
  const activeSpace = spaces.find((s) => s.id === selectedSpaceId);

  const handleChoose = async (node: DriveNode) => {
    if (node.is_folder) {
      setCurrentFolderId(node.id);
      return;
    }
    setSelectingId(node.id);
    try {
      await onSelect(node);
      onOpenChange(false);
    } finally {
      setSelectingId(null);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      maxWidthClass="w-full max-w-[calc(100vw-1rem)] sm:max-w-xl max-h-[90dvh] overflow-y-auto"
    >
      <div className="space-y-3 text-xs">
        <div className="flex flex-wrap gap-1.5">
          {spaces.map((sp) => (
            <button
              key={sp.id}
              type="button"
              onClick={() => {
                setSelectedSpaceId(sp.id);
                setCurrentFolderId(null);
              }}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg font-medium border transition-colors ${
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

        <div className="flex items-center gap-1 text-muted-foreground overflow-x-auto pb-1">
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

        <div className="border rounded-xl h-72 overflow-y-auto divide-y bg-muted/20">
          {nodesQuery.isLoading ? (
            <div className="flex items-center justify-center h-full gap-2 text-muted-foreground">
              <Loader2 className="w-4 h-4 animate-spin" /> Cargando...
            </div>
          ) : items.length === 0 ? (
            <div className="flex items-center justify-center h-full text-muted-foreground">
              No hay archivos compatibles en esta carpeta
            </div>
          ) : (
            items.map((item) => (
              <button
                key={item.id}
                type="button"
                disabled={selectingId === item.id}
                onClick={() => void handleChoose(item)}
                className="w-full flex items-center justify-between px-3.5 py-2.5 hover:bg-accent text-left transition-colors"
              >
                <span className="flex items-center gap-2.5 min-w-0">
                  {item.is_folder ? (
                    <Folder className="w-4 h-4 text-amber-500 fill-amber-500/20 shrink-0" />
                  ) : item.mime_type.startsWith('image/') ? (
                    <ImageIcon className="w-4 h-4 text-sky-500 shrink-0" />
                  ) : (
                    <FileText className="w-4 h-4 text-rose-500 shrink-0" />
                  )}
                  <span className="truncate font-medium">{item.name}</span>
                </span>
                <span className="text-[11px] text-muted-foreground shrink-0 ml-2">
                  {selectingId === item.id ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : item.is_folder ? (
                    <ChevronRight className="w-4 h-4" />
                  ) : (
                    formatBytes(item.size_bytes)
                  )}
                </span>
              </button>
            ))
          )}
        </div>
      </div>
    </Dialog>
  );
};
