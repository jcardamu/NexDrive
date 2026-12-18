import React from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  FileUp,
  Pause,
  Play,
  RotateCw,
  Trash2,
  X,
} from 'lucide-react';
import { formatBytes, formatEta, formatSpeed } from '@/lib/format';
import { useUploadStore } from '@/stores/uploadStore';
import { Dialog } from '@/components/ui/Dialog';

export const UploadManager: React.FC = () => {
  const {
    items,
    minimized,
    setMinimized,
    pauseItem,
    resumeItem,
    cancelItem,
    retryItem,
    resolveConflict,
    resolveAllConflicts,
    clearFinished,
  } = useUploadStore();

  const conflictItems = items.filter((i) => i.status === 'conflict');
  const activeConflict = conflictItems[0];

  if (items.length === 0) return null;

  const activeCount = items.filter(
    (i) => i.status === 'uploading' || i.status === 'queued'
  ).length;
  const completedCount = items.filter((i) => i.status === 'completed').length;
  const totalSpeed = items.reduce(
    (acc, i) => (i.status === 'uploading' ? acc + i.speedBps : acc),
    0
  );

  return (
    <>
      <div className="fixed bottom-4 right-4 z-40 w-[380px] max-w-[calc(100vw-2rem)] rounded-2xl border bg-card text-card-foreground shadow-2xl overflow-hidden">
        <div
          className="flex items-center justify-between px-4 py-3 bg-muted/60 border-b cursor-pointer select-none"
          onClick={() => setMinimized(!minimized)}
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-7 h-7 rounded-lg bg-primary/15 text-primary flex items-center justify-center shrink-0">
              <FileUp className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <p className="text-xs font-semibold truncate">
                {activeCount > 0
                  ? `Subiendo ${activeCount} archivo${activeCount > 1 ? 's' : ''}`
                  : `${completedCount}/${items.length} completado${completedCount !== 1 ? 's' : ''}`}
              </p>
              {activeCount > 0 && totalSpeed > 0 && (
                <p className="text-[11px] text-muted-foreground">
                  {formatSpeed(totalSpeed)}
                </p>
              )}
            </div>
          </div>
          <div className="flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
            {items.some((i) => i.status === 'completed' || i.status === 'cancelled') && (
              <button
                type="button"
                onClick={clearFinished}
                title="Limpiar completados"
                className="p-1.5 rounded-md hover:bg-accent text-muted-foreground hover:text-foreground"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            )}
            <button
              type="button"
              onClick={() => setMinimized(!minimized)}
              className="p-1.5 rounded-md hover:bg-accent text-muted-foreground hover:text-foreground"
              title={minimized ? 'Expandir' : 'Minimizar'}
            >
              {minimized ? (
                <ChevronUp className="w-4 h-4" />
              ) : (
                <ChevronDown className="w-4 h-4" />
              )}
            </button>
          </div>
        </div>

        {!minimized && (
          <div className="max-h-72 overflow-y-auto divide-y">
            {items.map((item) => (
              <div key={item.localId} className="px-4 py-2.5 space-y-1.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <p className="font-medium truncate" title={item.relativePath || item.filename}>
                      {item.filename}
                    </p>
                    <p className="text-[11px] text-muted-foreground truncate">
                      {formatBytes(item.bytesUploaded)} / {formatBytes(item.totalSize)}
                      {item.status === 'uploading' && item.speedBps > 0 && (
                        <> · {formatSpeed(item.speedBps)} · ETA {formatEta(item.etaSeconds)}</>
                      )}
                      {item.status === 'paused' && ' · En pausa'}
                      {item.status === 'queued' && ' · En cola'}
                      {item.status === 'conflict' && ' · Conflicto de nombre'}
                      {item.status === 'error' && ` · ${item.error || 'Error'}`}
                      {item.status === 'cancelled' && ' · Cancelado'}
                    </p>
                  </div>

                  <div className="flex items-center gap-1 shrink-0">
                    {item.status === 'completed' && (
                      <CheckCircle2 className="w-4 h-4 text-emerald-500" />
                    )}
                    {(item.status === 'uploading' || item.status === 'queued') && (
                      <button
                        type="button"
                        onClick={() => pauseItem(item.localId)}
                        className="p-1 rounded hover:bg-accent text-muted-foreground hover:text-foreground"
                        title="Pausar"
                      >
                        <Pause className="w-3.5 h-3.5" />
                      </button>
                    )}
                    {item.status === 'paused' && (
                      <button
                        type="button"
                        onClick={() => resumeItem(item.localId)}
                        className="p-1 rounded hover:bg-accent text-primary"
                        title="Reanudar"
                      >
                        <Play className="w-3.5 h-3.5" />
                      </button>
                    )}
                    {item.status === 'error' && (
                      <button
                        type="button"
                        onClick={() => retryItem(item.localId)}
                        className="p-1 rounded hover:bg-accent text-primary"
                        title="Reintentar"
                      >
                        <RotateCw className="w-3.5 h-3.5" />
                      </button>
                    )}
                    {item.status !== 'completed' && item.status !== 'cancelled' && (
                      <button
                        type="button"
                        onClick={() => cancelItem(item.localId)}
                        className="p-1 rounded hover:bg-accent text-muted-foreground hover:text-destructive"
                        title="Cancelar"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>

                {item.status !== 'completed' && item.status !== 'cancelled' && (
                  <div className="h-1.5 w-full rounded-full bg-muted overflow-hidden">
                    <div
                      className={`h-full transition-all duration-150 ${
                        item.status === 'error' || item.status === 'conflict'
                          ? 'bg-amber-500'
                          : 'bg-primary'
                      }`}
                      style={{ width: `${Math.max(2, item.progress)}%` }}
                    />
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Conflict Resolution Prompt Modal */}
      <Dialog
        open={Boolean(activeConflict)}
        onOpenChange={(open) => {
          if (!open && activeConflict) {
            cancelItem(activeConflict.localId);
          }
        }}
        title="Conflicto de archivo"
        description={
          conflictItems.length > 1
            ? `Hay ${conflictItems.length} archivos con nombres duplicados en esta carpeta.`
            : 'Ya existe un archivo con este nombre en la carpeta de destino.'
        }
        maxWidthClass="max-w-md"
      >
        {activeConflict && (
          <div className="space-y-4">
            <div className="flex items-start gap-3 p-3.5 rounded-xl bg-amber-500/10 border border-amber-500/20">
              <AlertTriangle className="w-5 h-5 text-amber-500 shrink-0 mt-0.5" />
              <div className="min-w-0 text-sm">
                <p className="font-semibold break-all">{activeConflict.filename}</p>
                <p className="text-xs text-muted-foreground mt-0.5">
                  Tamaño: {formatBytes(activeConflict.totalSize)}
                </p>
              </div>
            </div>

            <div className="space-y-2">
              <button
                type="button"
                onClick={() => resolveConflict(activeConflict.localId, 'replace')}
                className="w-full text-left px-4 py-3 rounded-xl border hover:bg-accent transition-colors"
              >
                <p className="text-sm font-medium">Reemplazar nueva versión</p>
                <p className="text-xs text-muted-foreground">
                  Actualiza el archivo conservando la versión anterior en el historial.
                </p>
              </button>
              <button
                type="button"
                onClick={() => resolveConflict(activeConflict.localId, 'rename')}
                className="w-full text-left px-4 py-3 rounded-xl border hover:bg-accent transition-colors"
              >
                <p className="text-sm font-medium">Mantener ambos</p>
                <p className="text-xs text-muted-foreground">
                  Guarda este archivo con un sufijo numérico único.
                </p>
              </button>
            </div>

            {conflictItems.length > 1 && (
              <div className="flex items-center justify-between pt-2 border-t text-xs">
                <span className="text-muted-foreground">Aplicar a todos ({conflictItems.length}):</span>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => resolveAllConflicts('replace')}
                    className="px-2.5 py-1 rounded-md border hover:bg-accent font-medium"
                  >
                    Reemplazar todos
                  </button>
                  <button
                    type="button"
                    onClick={() => resolveAllConflicts('rename')}
                    className="px-2.5 py-1 rounded-md border hover:bg-accent font-medium"
                  >
                    Mantener todos
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </Dialog>
    </>
  );
};
