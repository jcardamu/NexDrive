import React, { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Loader2, Sparkles } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/api/client';
import { useCapabilitiesStore } from '@/stores/capabilitiesStore';
import { Dialog } from '@/components/ui/Dialog';
import { ToggleSwitch } from '@/components/ui/ToggleSwitch';
import {
  BG_PROFILE_OPTIONS,
  SOLID_COLOR_PRESETS,
} from '@/components/studios/image/bg/types';
import type { BgRemoverProfile, DriveNode } from '@/types/api';

export interface BatchRemoveBgModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  nodes: DriveNode[];
}

export const BatchRemoveBgModal: React.FC<BatchRemoveBgModalProps> = ({
  open,
  onOpenChange,
  nodes,
}) => {
  const queryClient = useQueryClient();
  const defaultProfile = useCapabilitiesStore((s) => s.bgRemoverDefaultProfile);

  const [profile, setProfile] = useState<BgRemoverProfile>(defaultProfile || 'balanced');
  const [alphaMatting, setAlphaMatting] = useState(false);
  const [bgMode, setBgMode] = useState<'transparent' | 'solid'>('transparent');
  const [bgColor, setBgColor] = useState('#FFFFFF');
  const [autoCrop, setAutoCrop] = useState(false);
  const [paddingPct, setPaddingPct] = useState(5);
  const [outputFormat, setOutputFormat] = useState<'png' | 'webp'>('png');
  const [quality, setQuality] = useState(90);
  const [saveMode, setSaveMode] = useState<'copy' | 'new_version'>('copy');
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    setProfile(defaultProfile || 'balanced');
    setAlphaMatting(false);
    setBgMode('transparent');
    setBgColor('#FFFFFF');
    setAutoCrop(false);
    setPaddingPct(5);
    setOutputFormat('png');
    setQuality(90);
    setSaveMode('copy');
  }, [open, defaultProfile]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (nodes.length === 0) return;

    const normalizedColor = bgColor.trim().startsWith('#')
      ? bgColor.trim()
      : `#${bgColor.trim()}`;
    if (bgMode === 'solid' && !/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(normalizedColor)) {
      toast.error('Introduce un color hexadecimal válido (por ejemplo #FFFFFF).');
      return;
    }

    setSubmitting(true);
    try {
      await api.startRemoveBgBatch({
        node_ids: nodes.map((n) => n.id),
        profile,
        alpha_matting: alphaMatting,
        bg_mode: bgMode,
        bg_color: normalizedColor.toUpperCase(),
        auto_crop: autoCrop,
        padding_pct: Math.max(0, Math.min(25, paddingPct)),
        output_format: outputFormat,
        quality: Math.max(10, Math.min(100, quality)),
        save_mode: saveMode,
      });
      toast.success(
        nodes.length === 1
          ? 'Trabajo de eliminación de fondo encolado. Sigue el progreso en Campana → Tareas.'
          : `${nodes.length} imágenes encoladas para quitar fondo. Sigue el progreso en Campana → Tareas.`
      );
      void queryClient.invalidateQueries({ queryKey: ['jobs'] });
      onOpenChange(false);
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'No se pudo encolar el lote de eliminación de fondo'
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={
        nodes.length === 1
          ? `Quitar fondo a "${nodes[0].name}"`
          : `Quitar fondo con IA (${nodes.length} imágenes)`
      }
      description="El procesamiento se ejecutará en segundo plano. Podrás seguir el progreso en Campana → Tareas."
      maxWidthClass="w-full max-w-[calc(100vw-1rem)] sm:max-w-xl max-h-[90dvh] overflow-y-auto"
    >
      <form onSubmit={handleSubmit} className="space-y-3 text-xs">
        {/* AI Profile */}
        <div className="space-y-1.5">
          <label className="font-semibold text-foreground">Perfil de IA</label>
          <div className="grid grid-cols-2 gap-1.5">
            {BG_PROFILE_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setProfile(opt.id)}
                className={`px-2.5 py-2 rounded-xl border text-left transition-colors ${
                  profile === opt.id
                    ? 'bg-primary/15 border-primary text-primary'
                    : 'hover:bg-accent'
                }`}
              >
                <p className="font-semibold text-xs leading-tight">{opt.label}</p>
                <p className="text-[10px] text-muted-foreground mt-0.5 line-clamp-1">
                  {opt.description}
                </p>
              </button>
            ))}
          </div>
        </div>

        {/* Alpha Matting + Auto-crop toggles side-by-side */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl border bg-muted/20">
            <div className="min-w-0">
              <p className="font-medium text-foreground truncate">Alpha Matting</p>
              <p className="text-[10px] text-muted-foreground truncate">
                Cabello y bordes finos
              </p>
            </div>
            <ToggleSwitch
              size="sm"
              checked={alphaMatting}
              onCheckedChange={setAlphaMatting}
              aria-label="Activar Alpha Matting"
            />
          </div>

          <div className="px-3 py-2 rounded-xl border bg-muted/20 space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <p className="font-medium text-foreground truncate">Auto-recortar sujeto</p>
                <p className="text-[10px] text-muted-foreground truncate">
                  Quita márgenes vacíos
                </p>
              </div>
              <ToggleSwitch
                size="sm"
                checked={autoCrop}
                onCheckedChange={setAutoCrop}
                aria-label="Auto-recortar sujeto"
              />
            </div>
            {autoCrop && (
              <div className="space-y-0.5 pt-0.5">
                <div className="flex justify-between text-[11px]">
                  <span>Margen (padding)</span>
                  <span className="tabular-nums font-medium">{paddingPct}%</span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={25}
                  value={paddingPct}
                  onChange={(e) => setPaddingPct(Number(e.target.value))}
                  className="w-full accent-primary"
                />
              </div>
            )}
          </div>
        </div>

        {/* Background Mode */}
        <div className="space-y-1.5">
          <label className="font-semibold text-foreground">Fondo resultante</label>
          <div className="grid grid-cols-2 gap-1.5">
            {(
              [
                { id: 'transparent', label: 'Transparente' },
                { id: 'solid', label: 'Color sólido' },
              ] as const
            ).map((m) => (
              <button
                key={m.id}
                type="button"
                onClick={() => setBgMode(m.id)}
                className={`py-1.5 px-3 rounded-xl border font-medium transition-colors ${
                  bgMode === m.id
                    ? 'bg-primary text-primary-foreground border-primary'
                    : 'hover:bg-accent'
                }`}
              >
                {m.label}
              </button>
            ))}
          </div>

          {bgMode === 'solid' && (
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <input
                type="color"
                aria-label="Color de fondo sólido"
                value={bgColor}
                onChange={(e) => setBgColor(e.target.value.toUpperCase())}
                className="w-8 h-8 rounded-lg border cursor-pointer bg-transparent p-0.5"
              />
              <input
                type="text"
                value={bgColor}
                onChange={(e) => setBgColor(e.target.value)}
                placeholder="#FFFFFF"
                className="w-24 rounded-lg border bg-background px-2 py-1.5 font-mono text-xs"
              />
              <div className="flex items-center gap-1.5">
                {SOLID_COLOR_PRESETS.map((p) => (
                  <button
                    key={p.hex}
                    type="button"
                    title={p.label}
                    aria-label={`Color ${p.label}`}
                    onClick={() => setBgColor(p.hex)}
                    style={{ backgroundColor: p.hex }}
                    className={`w-6 h-6 rounded-full border-2 ${
                      bgColor.toUpperCase() === p.hex
                        ? 'border-primary ring-2 ring-primary/30'
                        : 'border-muted-foreground/40'
                    }`}
                  />
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Output Format & Save Mode */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          <div className="space-y-1">
            <label className="font-semibold text-foreground">Formato de salida</label>
            <div className="grid grid-cols-2 gap-1.5">
              {(
                [
                  { id: 'png', label: 'PNG' },
                  { id: 'webp', label: 'WEBP' },
                ] as const
              ).map((fmt) => (
                <button
                  key={fmt.id}
                  type="button"
                  onClick={() => setOutputFormat(fmt.id)}
                  className={`py-1.5 rounded-xl border font-semibold ${
                    outputFormat === fmt.id
                      ? 'bg-primary text-primary-foreground border-primary'
                      : 'hover:bg-accent'
                  }`}
                >
                  {fmt.label}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-1">
            <label className="font-semibold text-foreground">Destino de guardado</label>
            <div className="grid grid-cols-2 gap-1.5">
              {(
                [
                  { id: 'copy', label: 'Copias' },
                  { id: 'new_version', label: 'Nueva versión' },
                ] as const
              ).map((sm) => (
                <button
                  key={sm.id}
                  type="button"
                  onClick={() => setSaveMode(sm.id)}
                  className={`py-1.5 px-2 rounded-xl border font-medium ${
                    saveMode === sm.id
                      ? 'bg-primary text-primary-foreground border-primary'
                      : 'hover:bg-accent'
                  }`}
                >
                  {sm.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        {outputFormat === 'webp' && (
          <div className="space-y-0.5">
            <div className="flex justify-between">
              <span>Calidad WebP</span>
              <span className="tabular-nums font-medium">{quality}%</span>
            </div>
            <input
              type="range"
              min={10}
              max={100}
              value={quality}
              onChange={(e) => setQuality(Number(e.target.value))}
              className="w-full accent-primary"
            />
          </div>
        )}

        <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2 pt-2.5 border-t">
          <button
            type="button"
            onClick={() => onOpenChange(false)}
            className="px-4 py-2 rounded-xl border text-xs font-medium hover:bg-accent"
          >
            Cancelar
          </button>
          <button
            type="submit"
            disabled={submitting || nodes.length === 0}
            className="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-xl bg-primary text-primary-foreground text-xs font-semibold hover:opacity-95 disabled:opacity-50"
          >
            {submitting ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Sparkles className="w-3.5 h-3.5" />
            )}
            Quitar fondo ({nodes.length})
          </button>
        </div>
      </form>
    </Dialog>
  );
};
