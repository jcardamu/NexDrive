import React, { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Archive, FolderArchive, FolderOpen, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/api/client';
import { stripArchiveExtension } from '@/lib/convertHelpers';
import { Dialog } from '@/components/ui/Dialog';
import { DestinationModal } from '@/components/modals/DestinationModal';
import type { DriveNode } from '@/types/api';

interface CompressArchiveModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  nodes: DriveNode[];
  currentSpaceId?: string;
  currentParentId?: string | null;
}

export const CompressArchiveModal: React.FC<CompressArchiveModalProps> = ({
  open,
  onOpenChange,
  nodes,
  currentSpaceId,
  currentParentId = null,
}) => {
  const queryClient = useQueryClient();
  const [format, setFormat] = useState<'zip' | 'tar.gz'>('zip');
  const [outputName, setOutputName] = useState('');
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    const base =
      nodes.length === 1 ? stripArchiveExtension(nodes[0].name) : 'archivo-comprimido';
    setFormat('zip');
    setOutputName(`${base}.zip`);
  }, [open, nodes]);

  const handleFormatChange = (nextFmt: 'zip' | 'tar.gz') => {
    setFormat(nextFmt);
    const stem = outputName
      .replace(/\.tar\.gz$/i, '')
      .replace(/\.zip$/i, '')
      .trim();
    setOutputName(`${stem || 'archivo'}.${nextFmt}`);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (nodes.length === 0) return;
    const cleanName = outputName.trim() || `archivo.${format}`;
    setSubmitting(true);
    try {
      await api.compressArchive({
        node_ids: nodes.map((n) => n.id),
        format,
        output_name: cleanName,
        target_space_id: currentSpaceId ?? nodes[0].space_id,
        target_parent_id: currentParentId ?? nodes[0].parent_id,
      });
      toast.success(`Compresión a ${format.toUpperCase()} encolada`);
      void queryClient.invalidateQueries({ queryKey: ['jobs'] });
      onOpenChange(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error al comprimir');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Comprimir archivos"
      description={`Empaquetar ${nodes.length} elemento${nodes.length > 1 ? 's' : ''} en un archivo comprimido.`}
      maxWidthClass="max-w-md"
    >
      <form onSubmit={handleSubmit} className="space-y-4 text-xs">
        <div className="space-y-1.5">
          <label className="font-medium">Formato</label>
          <div className="grid grid-cols-2 gap-2">
            {(['zip', 'tar.gz'] as const).map((fmt) => (
              <button
                key={fmt}
                type="button"
                onClick={() => handleFormatChange(fmt)}
                className={`py-2.5 rounded-xl border font-semibold uppercase ${
                  format === fmt
                    ? 'bg-primary text-primary-foreground border-primary'
                    : 'hover:bg-accent'
                }`}
              >
                .{fmt}
              </button>
            ))}
          </div>
        </div>

        <div className="space-y-1">
          <label className="font-medium">Nombre del archivo</label>
          <input
            type="text"
            required
            value={outputName}
            onChange={(e) => setOutputName(e.target.value)}
            className="w-full rounded-xl border bg-background px-3 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-primary"
          />
        </div>

        <div className="flex justify-end gap-2 pt-2">
          <button
            type="button"
            onClick={() => onOpenChange(false)}
            className="px-4 py-2 rounded-xl border font-medium hover:bg-accent"
          >
            Cancelar
          </button>
          <button
            type="submit"
            disabled={submitting}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-primary text-primary-foreground font-semibold hover:opacity-95 disabled:opacity-50"
          >
            {submitting ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Archive className="w-3.5 h-3.5" />
            )}
            Comprimir
          </button>
        </div>
      </form>
    </Dialog>
  );
};

interface ExtractArchiveModalProps {
  node: DriveNode | null;
  onOpenChange: (open: boolean) => void;
}

export const ExtractArchiveModal: React.FC<ExtractArchiveModalProps> = ({
  node,
  onOpenChange,
}) => {
  const queryClient = useQueryClient();
  const [mode, setMode] = useState<'new_folder' | 'here' | 'target_folder'>('new_folder');
  const [folderName, setFolderName] = useState('');
  const [targetSpaceId, setTargetSpaceId] = useState<string | null>(null);
  const [targetParentId, setTargetParentId] = useState<string | null>(null);
  const [destPickerOpen, setDestPickerOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!node) return;
    setMode('new_folder');
    setFolderName(stripArchiveExtension(node.name));
    setTargetSpaceId(node.space_id);
    setTargetParentId(node.parent_id ?? null);
  }, [node]);

  if (!node) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    try {
      await api.extractArchive({
        node_id: node.id,
        mode,
        folder_name: mode === 'new_folder' ? folderName.trim() || null : null,
        target_space_id: mode === 'target_folder' ? targetSpaceId : null,
        target_parent_id: mode === 'target_folder' ? targetParentId : null,
      });
      toast.success('Extracción de archivo encolada');
      void queryClient.invalidateQueries({ queryKey: ['jobs'] });
      onOpenChange(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error al extraer archivo');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <>
      <Dialog
        open={Boolean(node)}
        onOpenChange={onOpenChange}
        title={`Extraer "${node.name}"`}
        description="Elige dónde descomprimir el contenido del archivo."
        maxWidthClass="max-w-md"
      >
        <form onSubmit={handleSubmit} className="space-y-4 text-xs">
          <div className="space-y-2">
            <label className="flex items-center gap-2 p-2.5 rounded-xl border cursor-pointer hover:bg-accent/50">
              <input
                type="radio"
                name="extract-mode"
                checked={mode === 'new_folder'}
                onChange={() => setMode('new_folder')}
              />
              <div>
                <p className="font-medium">Extraer en nueva carpeta</p>
                <p className="text-[11px] text-muted-foreground">
                  Crea una carpeta con el contenido extraído
                </p>
              </div>
            </label>

            {mode === 'new_folder' && (
              <input
                type="text"
                required
                value={folderName}
                onChange={(e) => setFolderName(e.target.value)}
                placeholder="Nombre de carpeta"
                className="w-full rounded-xl border bg-background px-3 py-2 text-xs"
              />
            )}

            <label className="flex items-center gap-2 p-2.5 rounded-xl border cursor-pointer hover:bg-accent/50">
              <input
                type="radio"
                name="extract-mode"
                checked={mode === 'here'}
                onChange={() => setMode('here')}
              />
              <div>
                <p className="font-medium">Extraer aquí</p>
                <p className="text-[11px] text-muted-foreground">
                  Coloca los archivos directamente en la carpeta actual
                </p>
              </div>
            </label>

            <label className="flex items-center gap-2 p-2.5 rounded-xl border cursor-pointer hover:bg-accent/50">
              <input
                type="radio"
                name="extract-mode"
                checked={mode === 'target_folder'}
                onChange={() => setMode('target_folder')}
              />
              <div>
                <p className="font-medium">Elegir carpeta de destino...</p>
                <p className="text-[11px] text-muted-foreground">
                  Selecciona cualquier espacio o carpeta de tu nube
                </p>
              </div>
            </label>

            {mode === 'target_folder' && (
              <button
                type="button"
                onClick={() => setDestPickerOpen(true)}
                className="w-full flex items-center justify-between px-3 py-2 rounded-xl border bg-muted/30 hover:bg-accent"
              >
                <span className="flex items-center gap-2">
                  <FolderOpen className="w-4 h-4 text-primary" />
                  {targetParentId ? 'Carpeta seleccionada' : 'Raíz del espacio'}
                </span>
                <span className="text-primary font-medium">Seleccionar...</span>
              </button>
            )}
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={() => onOpenChange(false)}
              className="px-4 py-2 rounded-xl border font-medium hover:bg-accent"
            >
              Cancelar
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-primary text-primary-foreground font-semibold hover:opacity-95 disabled:opacity-50"
            >
              {submitting ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <FolderArchive className="w-3.5 h-3.5" />
              )}
              Extraer
            </button>
          </div>
        </form>
      </Dialog>

      <DestinationModal
        open={destPickerOpen}
        onOpenChange={setDestPickerOpen}
        mode="copy"
        excludedNodeIds={[]}
        initialSpaceId={targetSpaceId ?? node.space_id}
        onConfirm={async (spId, parentId) => {
          setTargetSpaceId(spId);
          setTargetParentId(parentId);
        }}
      />
    </>
  );
};
