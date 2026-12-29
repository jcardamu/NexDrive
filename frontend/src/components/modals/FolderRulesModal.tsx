import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Loader2, Plus, Trash2, Wand2 } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/api/client';
import { Dialog } from '@/components/ui/Dialog';
import type { DriveNode } from '@/types/api';

interface FolderRulesModalProps {
  folder: DriveNode | null;
  onOpenChange: (open: boolean) => void;
}

const RULE_PRESETS = [
  {
    id: 'pdf_compress',
    label: 'PDF → Comprimir automáticamente',
    trigger: 'application/pdf',
    action: 'pdf.compress',
    config: { level: 'medium' },
  },
  {
    id: 'png_webp',
    label: 'PNG → Convertir a WebP',
    trigger: 'image/png',
    action: 'convert.webp',
    config: { quality: 85 },
  },
  {
    id: 'jpg_webp',
    label: 'JPEG → Convertir a WebP',
    trigger: 'image/jpeg',
    action: 'convert.webp',
    config: { quality: 85 },
  },
  {
    id: 'image_strip_exif',
    label: 'Imágenes → Eliminar EXIF/GPS',
    trigger: 'image/*',
    action: 'image.strip_exif',
    config: {},
  },
  {
    id: 'pdf_ocr',
    label: 'PDF → Ejecutar OCR (si está activo)',
    trigger: 'application/pdf',
    action: 'pdf.ocr',
    config: { languages: 'spa+eng' },
  },
] as const;

export const FolderRulesModal: React.FC<FolderRulesModalProps> = ({
  folder,
  onOpenChange,
}) => {
  const queryClient = useQueryClient();
  const [selectedPreset, setSelectedPreset] = useState<string>(RULE_PRESETS[0].id);
  const [customMime, setCustomMime] = useState('');
  const [creating, setCreating] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const rulesQuery = useQuery({
    queryKey: ['folder-rules', folder?.id],
    queryFn: () => api.listFolderRules(folder!.id),
    enabled: Boolean(folder),
  });

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!folder) return;
    const preset = RULE_PRESETS.find((p) => p.id === selectedPreset) ?? RULE_PRESETS[0];
    setCreating(true);
    try {
      await api.createFolderRule(folder.id, {
        trigger_mime_pattern: customMime.trim() || preset.trigger,
        action_type: preset.action,
        action_config_json: { ...preset.config },
        enabled: true,
      });
      setCustomMime('');
      toast.success('Regla de automatización creada');
      await queryClient.invalidateQueries({ queryKey: ['folder-rules', folder.id] });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error al crear la regla');
    } finally {
      setCreating(false);
    }
  };

  const handleDelete = async (ruleId: string) => {
    if (!folder) return;
    setDeletingId(ruleId);
    try {
      await api.deleteFolderRule(folder.id, ruleId);
      toast.success('Regla eliminada');
      await queryClient.invalidateQueries({ queryKey: ['folder-rules', folder.id] });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error al eliminar la regla');
    } finally {
      setDeletingId(null);
    }
  };

  const rules = rulesQuery.data?.items ?? [];

  return (
    <Dialog
      open={Boolean(folder)}
      onOpenChange={onOpenChange}
      title={folder ? `Reglas de "${folder.name}"` : 'Reglas de automatización'}
      description="Automatiza acciones cuando se suben archivos a esta carpeta."
      maxWidthClass="max-w-lg"
    >
      <div className="space-y-4 text-xs">
        <form onSubmit={handleCreate} className="space-y-3 p-3.5 rounded-xl border bg-muted/30">
          <div className="space-y-1">
            <label className="font-medium">Acción automática</label>
            <select
              value={selectedPreset}
              onChange={(e) => setSelectedPreset(e.target.value)}
              className="w-full rounded-xl border bg-background px-3 py-2 text-xs"
            >
              {RULE_PRESETS.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </select>
          </div>
          <div className="space-y-1">
            <label className="text-[11px] text-muted-foreground">
              Filtro MIME personalizado (opcional, ej: image/* o application/pdf)
            </label>
            <input
              type="text"
              value={customMime}
              onChange={(e) => setCustomMime(e.target.value)}
              placeholder={
                RULE_PRESETS.find((p) => p.id === selectedPreset)?.trigger ?? 'application/pdf'
              }
              className="w-full rounded-xl border bg-background px-3 py-2 text-xs"
            />
          </div>
          <button
            type="submit"
            disabled={creating}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-primary text-primary-foreground font-semibold hover:opacity-95 disabled:opacity-50"
          >
            {creating ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />}
            Añadir regla
          </button>
        </form>

        <div className="space-y-2">
          <h4 className="font-semibold text-[11px] uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
            <Wand2 className="w-3.5 h-3.5" /> Reglas activas ({rules.length})
          </h4>
          {rulesQuery.isLoading ? (
            <div className="py-6 flex items-center justify-center gap-2 text-muted-foreground">
              <Loader2 className="w-4 h-4 animate-spin" /> Cargando reglas...
            </div>
          ) : rules.length === 0 ? (
            <p className="py-6 text-center text-muted-foreground border rounded-xl bg-muted/20">
              No hay reglas configuradas en esta carpeta.
            </p>
          ) : (
            <div className="rounded-xl border divide-y">
              {rules.map((rule) => (
                <div
                  key={rule.id}
                  className="flex items-center justify-between gap-2 px-3.5 py-2.5"
                >
                  <div className="min-w-0">
                    <p className="font-semibold truncate">{rule.action_type}</p>
                    <p className="text-[11px] text-muted-foreground font-mono truncate">
                      MIME: {rule.trigger_mime_pattern}
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={deletingId === rule.id}
                    onClick={() => void handleDelete(rule.id)}
                    className="p-1.5 rounded-lg text-muted-foreground hover:text-destructive hover:bg-accent disabled:opacity-50"
                    title="Eliminar regla"
                  >
                    {deletingId === rule.id ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Trash2 className="w-3.5 h-3.5" />
                    )}
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </Dialog>
  );
};
