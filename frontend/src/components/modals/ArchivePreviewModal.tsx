import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  File,
  Folder,
  FolderArchive,
  Loader2,
  PackageOpen,
} from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/api/client';
import { formatBytes } from '@/lib/format';
import { Dialog } from '@/components/ui/Dialog';
import type { DriveNode } from '@/types/api';

interface ArchivePreviewModalProps {
  node: DriveNode | null;
  onOpenChange: (open: boolean) => void;
}

export const ArchivePreviewModal: React.FC<ArchivePreviewModalProps> = ({
  node,
  onOpenChange,
}) => {
  const queryClient = useQueryClient();
  const [extracting, setExtracting] = useState(false);

  const contentsQuery = useQuery({
    queryKey: ['archive-contents', node?.id],
    queryFn: () => api.getArchiveContents(node!.id),
    enabled: Boolean(node),
    retry: false,
  });

  const handleExtractHere = async () => {
    if (!node) return;
    setExtracting(true);
    try {
      await api.extractArchive({
        node_id: node.id,
        mode: 'here',
      });
      toast.success(`Extracción de "${node.name}" encolada`);
      void queryClient.invalidateQueries({ queryKey: ['jobs'] });
      onOpenChange(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error al extraer archivo');
    } finally {
      setExtracting(false);
    }
  };

  const data = contentsQuery.data;

  return (
    <Dialog
      open={Boolean(node)}
      onOpenChange={onOpenChange}
      title={node ? `Contenido de "${node.name}"` : 'Contenido del archivo'}
      description={
        data
          ? `${data.format.toUpperCase()} · ${data.total_files} archivo(s) · ${formatBytes(data.total_size)} sin comprimir`
          : 'Inspección del archivo comprimido sin necesidad de extraerlo.'
      }
      maxWidthClass="max-w-2xl"
    >
      <div className="space-y-4 text-xs">
        {contentsQuery.isLoading ? (
          <div className="py-12 flex items-center justify-center gap-2 text-muted-foreground">
            <Loader2 className="w-4 h-4 animate-spin" /> Leyendo índice del archivo...
          </div>
        ) : contentsQuery.isError ? (
          <div className="py-10 text-center text-muted-foreground space-y-2">
            <FolderArchive className="w-8 h-8 mx-auto opacity-50" />
            <p>
              {contentsQuery.error instanceof Error
                ? contentsQuery.error.message
                : 'No se pudo inspeccionar el contenido del archivo.'}
            </p>
          </div>
        ) : !data || data.entries.length === 0 ? (
          <div className="py-10 text-center text-muted-foreground">
            El archivo comprimido está vacío.
          </div>
        ) : (
          <>
            <div className="rounded-xl border overflow-hidden">
              <div className="grid grid-cols-12 gap-2 px-3 py-2 bg-muted/50 font-semibold text-muted-foreground border-b">
                <span className="col-span-6">Ruta</span>
                <span className="col-span-2 text-right">Tamaño</span>
                <span className="col-span-2 text-right">Comprimido</span>
                <span className="col-span-2 text-right">Ratio</span>
              </div>
              <div className="max-h-80 overflow-y-auto divide-y">
                {data.entries.map((entry) => {
                  const ratio =
                    !entry.is_dir && entry.size_bytes > 0
                      ? Math.max(
                          0,
                          Math.round((1 - entry.compressed_size / entry.size_bytes) * 100)
                        )
                      : 0;
                  return (
                    <div
                      key={entry.path}
                      className="grid grid-cols-12 gap-2 items-center px-3 py-2 hover:bg-accent/40"
                    >
                      <div className="col-span-6 flex items-center gap-2 min-w-0">
                        {entry.is_dir ? (
                          <Folder className="w-3.5 h-3.5 text-amber-500 shrink-0" />
                        ) : (
                          <File className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
                        )}
                        <span className="truncate font-mono text-[11px]" title={entry.path}>
                          {entry.path}
                        </span>
                      </div>
                      <span className="col-span-2 text-right tabular-nums text-muted-foreground">
                        {entry.is_dir ? '—' : formatBytes(entry.size_bytes)}
                      </span>
                      <span className="col-span-2 text-right tabular-nums text-muted-foreground">
                        {entry.is_dir ? '—' : formatBytes(entry.compressed_size)}
                      </span>
                      <span className="col-span-2 text-right tabular-nums font-medium">
                        {entry.is_dir || entry.size_bytes === 0 ? '—' : `-${ratio}%`}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
            {data.truncated && (
              <p className="text-[11px] text-amber-600 dark:text-amber-400">
                Se muestran solo las primeras entradas (archivo muy grande).
              </p>
            )}
          </>
        )}

        <div className="flex justify-end gap-2 pt-2 border-t">
          <button
            type="button"
            onClick={() => onOpenChange(false)}
            className="px-4 py-2 rounded-xl border font-medium hover:bg-accent"
          >
            Cerrar
          </button>
          <button
            type="button"
            disabled={extracting || !node}
            onClick={() => void handleExtractHere()}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-primary text-primary-foreground font-semibold hover:opacity-95 disabled:opacity-50"
          >
            {extracting ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <PackageOpen className="w-3.5 h-3.5" />
            )}
            Extraer aquí
          </button>
        </div>
      </div>
    </Dialog>
  );
};
