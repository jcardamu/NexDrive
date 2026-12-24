import React, { useEffect, useState } from 'react';
import { File, Folder, Loader2, Share2, Upload, X } from 'lucide-react';
import { toast } from 'sonner';
import { formatBytes } from '@/lib/format';
import type { Space } from '@/types/api';
import { mobileApi, uploadBlobChunked } from './mobileApi';
import { showLocalNotification } from './nativeAdapter';
import type { SharedIntentFile } from './types';

interface ShareIntentHandlerProps {
  open: boolean;
  files: SharedIntentFile[];
  initialSpaceId?: string | null;
  initialParentId?: string | null;
  onClose: () => void;
  onComplete?: () => void;
}

function base64ToBlob(base64: string, mimeType: string): Blob {
  const clean = base64.includes(',') ? base64.slice(base64.indexOf(',') + 1) : base64;
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType || 'application/octet-stream' });
}

async function resolveSharedFileBlob(item: SharedIntentFile): Promise<Blob> {
  if (item.blob) return item.blob;
  if (item.base64) return base64ToBlob(item.base64, item.mimeType);
  if (item.uri) {
    const res = await fetch(item.uri);
    return res.blob();
  }
  throw new Error(`No se pudo leer el contenido de "${item.name}".`);
}

export const ShareIntentHandler: React.FC<ShareIntentHandlerProps> = ({
  open,
  files,
  initialSpaceId = null,
  initialParentId = null,
  onClose,
  onComplete,
}) => {
  const [spaces, setSpaces] = useState<Space[]>([]);
  const [selectedSpaceId, setSelectedSpaceId] = useState<string>('');
  const [uploading, setUploading] = useState(false);
  const [progress, setProgress] = useState(0);
  const [currentLabel, setCurrentLabel] = useState('');

  useEffect(() => {
    if (!open) return;
    let active = true;
    void mobileApi
      .listSpaces()
      .then((res) => {
        if (!active) return;
        const list = res.items ?? [];
        setSpaces(list);
        if (initialSpaceId && list.some((s) => s.id === initialSpaceId)) {
          setSelectedSpaceId(initialSpaceId);
        } else if (list.length > 0) {
          setSelectedSpaceId(list[0].id);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [open, initialSpaceId]);

  if (!open || files.length === 0) return null;

  const totalBytes = files.reduce((sum, f) => sum + (f.size || 0), 0);

  const handleUploadAll = async () => {
    if (!selectedSpaceId) {
      toast.error('Selecciona un espacio de destino.');
      return;
    }

    setUploading(true);
    setProgress(0);
    let completed = 0;

    try {
      for (let i = 0; i < files.length; i += 1) {
        const item = files[i];
        setCurrentLabel(`${item.name} (${i + 1}/${files.length})`);
        const blob = await resolveSharedFileBlob(item);

        const targetParentId =
          selectedSpaceId === initialSpaceId ? (initialParentId ?? null) : null;
        await uploadBlobChunked({
          spaceId: selectedSpaceId,
          parentId: targetParentId,
          filename: item.name || `archivo_${i + 1}`,
          mimeType: item.mimeType || blob.type || 'application/octet-stream',
          blob,
          onProgress: (pct) => {
            const overall = Math.round(((i + pct / 100) / files.length) * 100);
            setProgress(overall);
          },
        });
        completed += 1;
      }

      const targetName = spaces.find((s) => s.id === selectedSpaceId)?.name || 'NexDrive';
      toast.success(`${completed} archivo${completed === 1 ? '' : 's'} subido${completed === 1 ? '' : 's'} a ${targetName}`);
      await showLocalNotification(
        'Subida completada en NexDrive',
        `${completed} archivo${completed === 1 ? '' : 's'} compartido${completed === 1 ? '' : 's'} guardado${completed === 1 ? '' : 's'} en ${targetName}.`
      );
      onComplete?.();
      onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error al subir los archivos compartidos.');
    } finally {
      setUploading(false);
      setCurrentLabel('');
      setProgress(0);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/55 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4">
      <div
        className="w-full sm:max-w-md rounded-t-3xl sm:rounded-2xl bg-card text-card-foreground border shadow-2xl p-5 space-y-4 max-h-[88vh] flex flex-col"
        style={{ paddingBottom: 'max(1.25rem, env(safe-area-inset-bottom))' }}
      >
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <Share2 className="w-5 h-5 text-primary" />
            <div>
              <h2 className="text-base font-semibold">Guardar en NexDrive</h2>
              <p className="text-[11px] text-muted-foreground">
                {files.length} elemento{files.length === 1 ? '' : 's'} compartido
                {files.length === 1 ? '' : 's'}
                {totalBytes > 0 ? ` · ${formatBytes(totalBytes)}` : ''}
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={uploading}
            onClick={onClose}
            aria-label="Cerrar"
            className="p-2 rounded-full hover:bg-accent text-muted-foreground"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto space-y-2 max-h-48">
          {files.map((item) => (
            <div
              key={item.id}
              className="flex items-center gap-2.5 p-2.5 rounded-xl border bg-background/60"
            >
              <File className="w-4 h-4 text-primary shrink-0" />
              <div className="min-w-0 flex-1">
                <p className="text-xs font-medium truncate">{item.name}</p>
                <p className="text-[10px] text-muted-foreground">
                  {item.mimeType || 'archivo'}
                  {item.size > 0 ? ` · ${formatBytes(item.size)}` : ''}
                </p>
              </div>
            </div>
          ))}
        </div>

        <div className="space-y-1.5">
          <label htmlFor="share-intent-space" className="text-xs font-medium flex items-center gap-1.5">
            <Folder className="w-3.5 h-3.5 text-muted-foreground" />
            Carpeta / Espacio de destino
          </label>
          <select
            id="share-intent-space"
            disabled={uploading}
            value={selectedSpaceId}
            onChange={(e) => setSelectedSpaceId(e.target.value)}
            className="w-full min-h-[44px] px-3 rounded-xl border bg-background text-sm"
          >
            {spaces.map((sp) => (
              <option key={sp.id} value={sp.id}>
                {sp.name}
              </option>
            ))}
          </select>
        </div>

        {uploading && (
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span className="truncate">{currentLabel}</span>
              <span>{progress}%</span>
            </div>
            <div className="h-1.5 w-full rounded-full bg-muted overflow-hidden">
              <div
                className="h-full bg-primary transition-all duration-150"
                style={{ width: `${Math.max(4, progress)}%` }}
              />
            </div>
          </div>
        )}

        <button
          type="button"
          disabled={uploading || !selectedSpaceId}
          onClick={() => void handleUploadAll()}
          className="w-full min-h-[48px] rounded-xl bg-primary text-primary-foreground font-semibold text-sm flex items-center justify-center gap-2 disabled:opacity-50"
        >
          {uploading ? (
            <>
              <Loader2 className="w-4 h-4 animate-spin" />
              Subiendo ({progress}%)...
            </>
          ) : (
            <>
              <Upload className="w-4 h-4" />
              Subir {files.length} archivo{files.length === 1 ? '' : 's'}
            </>
          )}
        </button>
      </div>
    </div>
  );
};
