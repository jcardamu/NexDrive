import React, { useEffect, useState } from 'react';
import { BatteryCharging, Camera, Folder, Loader2, Trash2, Upload, Wifi, X } from 'lucide-react';
import { toast } from 'sonner';
import type { Space } from '@/types/api';
import { mobileApi } from './mobileApi';
import { DEFAULT_PHOTO_BACKUP_CONFIG, PhotoBackupService } from './PhotoBackupService';
import type { PhotoBackupConfig } from './types';

interface PhotoBackupSettingsModalProps {
  open: boolean;
  onClose: () => void;
}

export const PhotoBackupSettingsModal: React.FC<PhotoBackupSettingsModalProps> = ({
  open,
  onClose,
}) => {
  const [config, setConfig] = useState<PhotoBackupConfig>(DEFAULT_PHOTO_BACKUP_CONFIG);
  const [spaces, setSpaces] = useState<Space[]>([]);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    let active = true;
    void PhotoBackupService.loadConfig().then((cfg) => {
      if (active) setConfig(cfg);
    });
    void mobileApi
      .listSpaces()
      .then((res) => {
        if (!active) return;
        setSpaces(res.items ?? []);
        setConfig((prev) =>
          prev.targetSpaceId || res.items.length === 0
            ? prev
            : { ...prev, targetSpaceId: res.items[0].id }
        );
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [open]);

  if (!open) return null;

  const update = async (patch: Partial<PhotoBackupConfig>) => {
    setSaving(true);
    try {
      const next = await PhotoBackupService.saveConfig(patch);
      setConfig(next);
    } finally {
      setSaving(false);
    }
  };

  const handleResetDedup = async () => {
    await PhotoBackupService.resetDeduplicationIndex();
    const fresh = await PhotoBackupService.loadConfig();
    setConfig(fresh);
    toast.success('Índice SHA-256 de deduplicación reiniciado');
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4">
      <div
        className="w-full sm:max-w-md rounded-t-3xl sm:rounded-2xl bg-card text-card-foreground border shadow-2xl p-5 space-y-4 max-h-[90vh] overflow-y-auto"
        style={{ paddingBottom: 'max(1.25rem, env(safe-area-inset-bottom))' }}
      >
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <Camera className="w-5 h-5 text-pink-500" />
            <div>
              <h2 className="text-base font-semibold">Copia automática de fotos</h2>
              <p className="text-[11px] text-muted-foreground">
                Con deduplicación SHA-256 para evitar duplicados
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Cerrar"
            className="p-2 rounded-full hover:bg-accent text-muted-foreground"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Enable toggle */}
        <label className="flex items-center justify-between gap-3 p-3.5 rounded-xl border bg-background/60 cursor-pointer">
          <div>
            <p className="text-sm font-semibold">Activar copia de seguridad</p>
            <p className="text-[11px] text-muted-foreground">
              Sube fotos nuevas del dispositivo automáticamente
            </p>
          </div>
          <input
            type="checkbox"
            checked={config.enabled}
            onChange={(e) => void update({ enabled: e.target.checked })}
            className="w-5 h-5 accent-primary"
          />
        </label>

        {/* Space / Album selector */}
        <div className="space-y-2.5">
          <div className="space-y-1">
            <label htmlFor="pb-space" className="text-xs font-medium flex items-center gap-1.5">
              <Folder className="w-3.5 h-3.5 text-muted-foreground" />
              Espacio de destino
            </label>
            <select
              id="pb-space"
              value={config.targetSpaceId ?? ''}
              onChange={(e) => void update({ targetSpaceId: e.target.value || null })}
              className="w-full min-h-[44px] px-3 rounded-xl border bg-background text-sm"
            >
              {spaces.length === 0 && <option value="">Personal (cargando...)</option>}
              {spaces.map((sp) => (
                <option key={sp.id} value={sp.id}>
                  {sp.name}
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1">
            <label htmlFor="pb-album" className="text-xs font-medium">
              Álbum del dispositivo
            </label>
            <select
              id="pb-album"
              value={config.albumName}
              onChange={(e) => void update({ albumName: e.target.value })}
              className="w-full min-h-[44px] px-3 rounded-xl border bg-background text-sm"
            >
              <option value="Cámara">Cámara (DCIM)</option>
              <option value="Capturas">Capturas de pantalla</option>
              <option value="WhatsApp Images">WhatsApp Images</option>
              <option value="Todas las fotos">Todas las fotos</option>
            </select>
          </div>
        </div>

        {/* Constraints */}
        <div className="space-y-2">
          <label className="flex items-center justify-between gap-3 p-3 rounded-xl border cursor-pointer">
            <div className="flex items-center gap-2.5">
              <Wifi className="w-4 h-4 text-primary" />
              <span className="text-sm">Solo con Wi-Fi</span>
            </div>
            <input
              type="checkbox"
              checked={config.wifiOnly}
              onChange={(e) => void update({ wifiOnly: e.target.checked })}
              className="w-4 h-4 accent-primary"
            />
          </label>

          <label className="flex items-center justify-between gap-3 p-3 rounded-xl border cursor-pointer">
            <div className="flex items-center gap-2.5">
              <BatteryCharging className="w-4 h-4 text-emerald-500" />
              <span className="text-sm">Solo mientras carga</span>
            </div>
            <input
              type="checkbox"
              checked={config.chargingOnly}
              onChange={(e) => void update({ chargingOnly: e.target.checked })}
              className="w-4 h-4 accent-primary"
            />
          </label>

          <label className="flex items-center justify-between gap-3 p-3 rounded-xl border cursor-pointer">
            <div className="flex items-center gap-2.5">
              <Upload className="w-4 h-4 text-sky-500" />
              <span className="text-sm">Incluir vídeos</span>
            </div>
            <input
              type="checkbox"
              checked={config.includeVideos}
              onChange={(e) => void update({ includeVideos: e.target.checked })}
              className="w-4 h-4 accent-primary"
            />
          </label>
        </div>

        {/* Stats */}
        <div className="flex items-center justify-between p-3 rounded-xl bg-muted/50 text-xs">
          <div>
            <p className="font-medium">Elementos respaldados: {config.uploadedCount}</p>
            <p className="text-muted-foreground">
              Última ejecución:{' '}
              {config.lastRunAt ? new Date(config.lastRunAt).toLocaleString('es-ES') : 'Nunca'}
            </p>
          </div>
          <button
            type="button"
            onClick={() => void handleResetDedup()}
            className="px-2.5 py-1.5 rounded-lg border text-muted-foreground hover:text-destructive hover:border-destructive/40 flex items-center gap-1"
          >
            <Trash2 className="w-3.5 h-3.5" />
            Reiniciar
          </button>
        </div>

        {saving && (
          <div className="flex items-center justify-center gap-2 text-xs text-muted-foreground">
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
            Guardando preferencias...
          </div>
        )}
      </div>
    </div>
  );
};
