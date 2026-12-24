import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  Download,
  File,
  Loader2,
  RefreshCw,
  Trash2,
  WifiOff,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { saveBlobToNativeDownloads } from '@/lib/authenticatedMedia';
import { formatBytes } from '@/lib/format';
import { isNativeApp } from '@/lib/platform';
import { OfflineFilesManager } from './OfflineFilesManager';
import type { OfflineFileEntry } from './types';

interface OfflineFilesModalProps {
  open: boolean;
  onClose: () => void;
}

export const OfflineFilesModal: React.FC<OfflineFilesModalProps> = ({ open, onClose }) => {
  const [entries, setEntries] = useState<OfflineFileEntry[]>([]);
  const [syncing, setSyncing] = useState(false);

  useEffect(() => {
    if (!open) return;
    let active = true;
    void OfflineFilesManager.loadIndex().then((list) => {
      if (active) setEntries(list);
    });
    const unsub = OfflineFilesManager.subscribe((next) => {
      if (active) setEntries(next);
    });
    return () => {
      active = false;
      unsub();
    };
  }, [open]);

  if (!open) return null;

  const totalBytes = entries.reduce((sum, e) => sum + (e.size || 0), 0);

  const handleSync = async () => {
    setSyncing(true);
    try {
      const res = await OfflineFilesManager.syncPending();
      if (res.errors > 0) {
        toast.warning(`Sincronizados: ${res.synced} · Con error: ${res.errors}`);
      } else {
        toast.success(`Archivos offline al día (${res.synced})`);
      }
    } finally {
      setSyncing(false);
    }
  };

  const handleOpenOffline = async (entry: OfflineFileEntry) => {
    const blob = await OfflineFilesManager.readOfflineBlob(entry);
    if (!blob) {
      toast.error('No se encontró la copia local del archivo.');
      return;
    }
    if (isNativeApp()) {
      try {
        await saveBlobToNativeDownloads(
          blob,
          entry.name,
          entry.mimeType || blob.type || 'application/octet-stream'
        );
      } catch {
        // Error toast already shown by saveBlobToNativeDownloads
      }
      return;
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = entry.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };

  const handleUnpin = async (nodeId: string) => {
    await OfflineFilesManager.unpinNode(nodeId);
    toast.success('Eliminado del almacenamiento offline');
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4">
      <div
        className="w-full sm:max-w-md rounded-t-3xl sm:rounded-2xl bg-card text-card-foreground border shadow-2xl p-5 space-y-4 max-h-[88vh] flex flex-col"
        style={{ paddingBottom: 'max(1.25rem, env(safe-area-inset-bottom))' }}
      >
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <WifiOff className="w-5 h-5 text-indigo-500" />
            <div>
              <h2 className="text-base font-semibold">Archivos offline</h2>
              <p className="text-[11px] text-muted-foreground">
                {entries.length} {entries.length === 1 ? 'archivo' : 'archivos'} ·{' '}
                {formatBytes(totalBytes)} en dispositivo
              </p>
            </div>
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              disabled={syncing}
              onClick={() => void handleSync()}
              aria-label="Sincronizar archivos offline"
              className="p-2 rounded-full hover:bg-accent text-muted-foreground disabled:opacity-50"
            >
              {syncing ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <RefreshCw className="w-4 h-4" />
              )}
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Cerrar"
              className="p-2 rounded-full hover:bg-accent text-muted-foreground"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto space-y-2">
          {entries.length === 0 ? (
            <div className="py-10 text-center space-y-2 text-muted-foreground">
              <WifiOff className="w-10 h-10 mx-auto opacity-40" />
              <p className="text-sm font-medium text-foreground">Sin archivos fijados</p>
              <p className="text-xs max-w-xs mx-auto">
                Fija documentos importantes para abrirlos sin conexión. Se guardan en el
                almacenamiento privado de NexDrive.
              </p>
            </div>
          ) : (
            entries.map((entry) => (
              <div
                key={entry.nodeId}
                className="flex items-center justify-between gap-2 p-3 rounded-xl border bg-background/60"
              >
                <div className="flex items-center gap-3 min-w-0 flex-1">
                  <File className="w-5 h-5 text-primary shrink-0" />
                  <div className="min-w-0">
                    <p className="text-sm font-medium truncate">{entry.name}</p>
                    <p className="text-[11px] text-muted-foreground flex items-center gap-1.5">
                      <span>{formatBytes(entry.size)}</span>
                      {entry.status === 'synced' && (
                        <CheckCircle2 className="w-3 h-3 text-emerald-500" />
                      )}
                      {entry.status === 'error' && (
                        <span className="text-destructive">Error de sync</span>
                      )}
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    onClick={() => void handleOpenOffline(entry)}
                    aria-label="Abrir copia local"
                    className="p-2 rounded-lg hover:bg-accent text-primary"
                  >
                    <Download className="w-4 h-4" />
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleUnpin(entry.nodeId)}
                    aria-label="Quitar de offline"
                    className="p-2 rounded-lg hover:bg-destructive/10 text-muted-foreground hover:text-destructive"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
};
