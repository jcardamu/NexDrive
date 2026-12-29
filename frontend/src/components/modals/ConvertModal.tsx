import React, { useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ChevronDown,
  ChevronRight,
  FolderOpen,
  Loader2,
  RefreshCw,
  Sliders,
} from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/api/client';
import {
  areAllImageNodes,
  findFormatRule,
  getCommonTargetFormats,
  getSourceFormat,
} from '@/lib/convertHelpers';
import { Dialog } from '@/components/ui/Dialog';
import { DestinationModal } from '@/components/modals/DestinationModal';
import type { ConvertOptions, DriveNode } from '@/types/api';

interface ConvertModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  nodes: DriveNode[];
  initialMergeImagesToPdf?: boolean;
  currentSpaceId?: string;
  currentParentId?: string | null;
}

export const ConvertModal: React.FC<ConvertModalProps> = ({
  open,
  onOpenChange,
  nodes,
  initialMergeImagesToPdf = false,
  currentSpaceId,
  currentParentId = null,
}) => {
  const queryClient = useQueryClient();
  const formatsQuery = useQuery({
    queryKey: ['convert-formats'],
    queryFn: () => api.getConvertFormats(),
    staleTime: 60_000,
    enabled: open,
  });

  const formats = formatsQuery.data;
  const availableTargets = useMemo(
    () => getCommonTargetFormats(nodes, formats),
    [nodes, formats]
  );
  const allImages = useMemo(() => areAllImageNodes(nodes, formats), [nodes, formats]);

  const [targetFormat, setTargetFormat] = useState('');
  const [mergeImagesToPdf, setMergeImagesToPdf] = useState(initialMergeImagesToPdf);
  const [batchOutputMode, setBatchOutputMode] = useState<'same_folder' | 'new_folder' | 'zip'>(
    'same_folder'
  );
  const [outputName, setOutputName] = useState('');
  const [useCustomDest, setUseCustomDest] = useState(false);
  const [targetSpaceId, setTargetSpaceId] = useState<string | null>(null);
  const [targetParentId, setTargetParentId] = useState<string | null>(null);
  const [destPickerOpen, setDestPickerOpen] = useState(false);

  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [quality, setQuality] = useState(85);
  const [width, setWidth] = useState('');
  const [height, setHeight] = useState('');
  const [stripExif, setStripExif] = useState(false);
  const [dpi, setDpi] = useState(150);
  const [pageRange, setPageRange] = useState('');
  const [resolution, setResolution] = useState<
    'original' | '1080p' | '720p' | '480p' | '360p'
  >('original');
  const [crf, setCrf] = useState(23);
  const [removeAudio, setRemoveAudio] = useState(false);
  const [startTime, setStartTime] = useState('');
  const [endTime, setEndTime] = useState('');
  const [bitrate, setBitrate] = useState('192k');
  const [submitting, setSubmitting] = useState(false);

  const sourceFormat = useMemo(
    () => (nodes.length === 1 ? getSourceFormat(nodes[0]) : ''),
    [nodes]
  );

  const hasOptimizationChanges = useMemo(() => {
    const primaryCat = nodes[0] ? findFormatRule(nodes[0], formats)?.category ?? 'image' : 'image';
    if (primaryCat === 'image') {
      return quality !== 85 || width.trim() !== '' || height.trim() !== '' || stripExif;
    }
    if (primaryCat === 'pdf') {
      return dpi !== 150 || pageRange.trim() !== '';
    }
    if (primaryCat === 'video') {
      return resolution !== 'original' || crf !== 23 || removeAudio || startTime.trim() !== '' || endTime.trim() !== '';
    }
    if (primaryCat === 'audio') {
      return bitrate !== '192k' || startTime.trim() !== '' || endTime.trim() !== '';
    }
    return false;
  }, [nodes, formats, quality, width, height, stripExif, dpi, pageRange, resolution, crf, removeAudio, startTime, endTime, bitrate]);

  const pickPreferredTarget = useMemo(() => {
    return (src: string, targets: string[]): string => {
      if (targets.length === 0) return '';
      const norm = src.toLowerCase();
      const prefs: Record<string, string[]> = {
        png: ['webp', 'jpg', 'jpeg', 'pdf'],
        jpg: ['webp', 'png', 'pdf'],
        jpeg: ['webp', 'png', 'pdf'],
        webp: ['png', 'jpg', 'jpeg', 'pdf'],
        gif: ['mp4', 'webp', 'png'],
        docx: ['pdf', 'odt', 'txt', 'md'],
        doc: ['pdf', 'docx', 'odt'],
        xlsx: ['pdf', 'csv', 'ods'],
        pptx: ['pdf', 'odp'],
        pdf: ['docx', 'png', 'jpg', 'webp'],
      };
      for (const p of prefs[norm] ?? []) {
        if (targets.includes(p)) return p;
      }
      const alt = targets.find((t) => {
        const tn = t.toLowerCase();
        return tn !== norm && !(norm === 'jpg' && tn === 'jpeg') && !(norm === 'jpeg' && tn === 'jpg');
      });
      return alt ?? targets[0];
    };
  }, []);

  const isSameFormat = (fmt: string): boolean => {
    if (!sourceFormat || nodes.length !== 1) return false;
    const f = fmt.toLowerCase();
    const s = sourceFormat.toLowerCase();
    return f === s || (s === 'jpg' && f === 'jpeg') || (s === 'jpeg' && f === 'jpg');
  };

  useEffect(() => {
    if (!open) return;
    setMergeImagesToPdf(initialMergeImagesToPdf);
    setBatchOutputMode('same_folder');
    setOutputName(initialMergeImagesToPdf ? 'imagenes-combinadas.pdf' : '');
    setUseCustomDest(false);
    setTargetSpaceId(currentSpaceId ?? nodes[0]?.space_id ?? null);
    setTargetParentId(currentParentId ?? nodes[0]?.parent_id ?? null);
    setAdvancedOpen(false);
    setQuality(85);
    setWidth('');
    setHeight('');
    setStripExif(false);
    setDpi(150);
    setPageRange('');
    setResolution('original');
    setCrf(23);
    setRemoveAudio(false);
    setStartTime('');
    setEndTime('');
    setBitrate('192k');
  }, [open, initialMergeImagesToPdf, currentSpaceId, currentParentId, nodes]);

  useEffect(() => {
    if (!open) return;
    if (initialMergeImagesToPdf && availableTargets.includes('pdf')) {
      setTargetFormat('pdf');
      return;
    }
    if (availableTargets.length === 0) return;
    const currentIsInvalid =
      !availableTargets.includes(targetFormat) ||
      (!hasOptimizationChanges && isSameFormat(targetFormat));
    if (currentIsInvalid) {
      setTargetFormat(pickPreferredTarget(sourceFormat, availableTargets));
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, availableTargets, initialMergeImagesToPdf, sourceFormat, hasOptimizationChanges]);

  const primaryRule = useMemo(
    () => (nodes[0] ? findFormatRule(nodes[0], formats) : undefined),
    [nodes, formats]
  );

  const category = primaryRule?.category ?? 'image';
  const isBatch = nodes.length > 1;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!targetFormat || nodes.length === 0) return;
    setSubmitting(true);
    try {
      const options: ConvertOptions = {};
      if (category === 'image') {
        options.quality = quality;
        if (width.trim()) options.width = Number(width);
        if (height.trim()) options.height = Number(height);
        if (stripExif) options.strip_exif = true;
      } else if (category === 'pdf') {
        options.dpi = dpi;
        if (pageRange.trim()) options.page_range = pageRange.trim();
        if (targetFormat === 'jpg' || targetFormat === 'webp') {
          options.quality = quality;
        }
      } else if (category === 'video') {
        if (targetFormat !== 'gif') {
          options.resolution = resolution;
          options.crf = crf;
        }
        if (removeAudio) options.remove_audio = true;
        if (startTime.trim()) options.start_time = startTime.trim();
        if (endTime.trim()) options.end_time = endTime.trim();
        if (['mp3', 'aac', 'ogg', 'm4a'].includes(targetFormat)) {
          options.bitrate = bitrate;
        }
      } else if (category === 'audio') {
        options.bitrate = bitrate;
        if (startTime.trim()) options.start_time = startTime.trim();
        if (endTime.trim()) options.end_time = endTime.trim();
      }

      const res = await api.convertFiles({
        node_id: nodes.length === 1 ? nodes[0].id : null,
        node_ids: nodes.length > 1 ? nodes.map((n) => n.id) : undefined,
        target_format: targetFormat,
        merge_images_to_pdf: allImages && targetFormat === 'pdf' ? mergeImagesToPdf : false,
        batch_output_mode: isBatch ? batchOutputMode : 'same_folder',
        target_space_id: useCustomDest ? targetSpaceId : null,
        target_parent_id: useCustomDest ? targetParentId : null,
        output_name: outputName.trim() || null,
        options,
      });

      const count = res.jobs?.length ?? (res.job ? 1 : 1);
      toast.success(
        count > 1
          ? `${count} trabajos de conversión encolados`
          : 'Trabajo de conversión encolado'
      );
      void queryClient.invalidateQueries({ queryKey: ['jobs'] });
      onOpenChange(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error al iniciar conversión');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <>
      <Dialog
        open={open}
        onOpenChange={onOpenChange}
        title={
          initialMergeImagesToPdf
            ? 'Combinar imágenes en PDF'
            : nodes.length === 1
            ? `Convertir "${nodes[0].name}"`
            : `Convertir ${nodes.length} archivos`
        }
        description="Conversión en segundo plano con progreso en tiempo real."
        maxWidthClass="w-full max-w-[calc(100vw-1rem)] sm:max-w-lg max-h-[90dvh] overflow-y-auto"
      >
        {formatsQuery.isLoading ? (
          <div className="py-12 flex items-center justify-center gap-2 text-xs text-muted-foreground">
            <Loader2 className="w-4 h-4 animate-spin" /> Cargando formatos compatibles...
          </div>
        ) : availableTargets.length === 0 ? (
          <div className="py-8 text-center space-y-2 text-xs text-muted-foreground">
            <p className="font-medium text-foreground">
              No hay formatos de destino comunes disponibles para la selección actual.
            </p>
            <p>Asegúrate de seleccionar archivos compatibles entre sí.</p>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-4 text-xs">
            {/* Target Format */}
            <div className="space-y-1.5">
              <label className="font-medium">Formato de destino</label>
              <div className="flex flex-wrap gap-1.5">
                {availableTargets.map((fmt) => {
                  const sameDisabled = isSameFormat(fmt) && !hasOptimizationChanges;
                  return (
                    <button
                      key={fmt}
                      type="button"
                      disabled={sameDisabled}
                      title={
                        sameDisabled
                          ? 'Mismo formato que el original. Cambia calidad, resolución o compresión en Opciones avanzadas para re-codificar.'
                          : undefined
                      }
                      onClick={() => setTargetFormat(fmt)}
                      className={`px-3 py-1.5 rounded-lg border font-semibold uppercase tracking-wide transition-colors ${
                        sameDisabled
                          ? 'opacity-40 cursor-not-allowed bg-muted text-muted-foreground'
                          : targetFormat === fmt
                          ? 'bg-primary text-primary-foreground border-primary'
                          : 'hover:bg-accent'
                      }`}
                    >
                      {fmt}
                    </button>
                  );
                })}
              </div>
              {nodes.length === 1 && availableTargets.some((f) => isSameFormat(f)) && !hasOptimizationChanges && (
                <p className="text-[11px] text-muted-foreground">
                  El mismo formato está deshabilitado hasta que ajustes calidad, resolución o compresión en Opciones avanzadas.
                </p>
              )}
              {primaryRule && (
                <p className="text-[11px] text-muted-foreground">
                  Motor: <span className="font-medium">{primaryRule.engine}</span>
                </p>
              )}
            </div>

            {/* Merge images to PDF option */}
            {allImages && targetFormat === 'pdf' && nodes.length >= 1 && (
              <label className="flex items-center gap-2 p-2.5 rounded-xl border bg-muted/30 cursor-pointer">
                <input
                  type="checkbox"
                  checked={mergeImagesToPdf}
                  onChange={(e) => setMergeImagesToPdf(e.target.checked)}
                  className="rounded border"
                />
                <span>Combinar todas las imágenes en un único archivo PDF multipágina</span>
              </label>
            )}

            {/* Batch Output Mode */}
            {isBatch && !(allImages && targetFormat === 'pdf' && mergeImagesToPdf) && (
              <div className="space-y-1.5">
                <label className="font-medium">Salida por lotes</label>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-1.5">
                  {(
                    [
                      { id: 'same_folder', label: 'Misma carpeta' },
                      { id: 'new_folder', label: 'Nueva carpeta' },
                      { id: 'zip', label: 'Archivo ZIP' },
                    ] as const
                  ).map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => setBatchOutputMode(m.id)}
                      className={`py-2 px-2 rounded-xl border font-medium ${
                        batchOutputMode === m.id
                          ? 'bg-primary/15 border-primary text-primary'
                          : 'hover:bg-accent'
                      }`}
                    >
                      {m.label}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Optional Output Name */}
            <div className="space-y-1">
              <label className="font-medium">
                Nombre de salida {isBatch && batchOutputMode === 'same_folder' ? '(opcional)' : '(opcional)'}
              </label>
              <input
                type="text"
                value={outputName}
                onChange={(e) => setOutputName(e.target.value)}
                placeholder="Automático según archivo original"
                className="w-full rounded-xl border bg-background px-3 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-primary"
              />
            </div>

            {/* Destination folder picker */}
            <div className="space-y-2">
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={useCustomDest}
                  onChange={(e) => setUseCustomDest(e.target.checked)}
                  className="rounded border"
                />
                <span>Guardar en otra carpeta de destino</span>
              </label>
              {useCustomDest && (
                <button
                  type="button"
                  onClick={() => setDestPickerOpen(true)}
                  className="w-full flex items-center justify-between px-3 py-2 rounded-xl border bg-muted/30 hover:bg-accent"
                >
                  <span className="flex items-center gap-2">
                    <FolderOpen className="w-4 h-4 text-primary" />
                    {targetParentId ? 'Carpeta seleccionada' : 'Raíz del espacio'}
                  </span>
                  <span className="text-primary font-medium">Cambiar...</span>
                </button>
              )}
            </div>

            {/* Collapsible Advanced Options */}
            {(category === 'image' ||
              category === 'pdf' ||
              category === 'video' ||
              category === 'audio') && (
              <div className="rounded-xl border overflow-hidden">
                <button
                  type="button"
                  onClick={() => setAdvancedOpen((o) => !o)}
                  className="w-full flex items-center justify-between px-3.5 py-2.5 bg-muted/30 hover:bg-muted/50 font-medium"
                >
                  <span className="flex items-center gap-2">
                    <Sliders className="w-3.5 h-3.5 text-primary" />
                    Opciones avanzadas
                  </span>
                  {advancedOpen ? (
                    <ChevronDown className="w-4 h-4" />
                  ) : (
                    <ChevronRight className="w-4 h-4" />
                  )}
                </button>

                {advancedOpen && (
                  <div className="p-3.5 space-y-3 border-t">
                    {category === 'image' && (
                      <>
                        <div className="space-y-1">
                          <div className="flex justify-between">
                            <span>Calidad</span>
                            <span className="font-semibold">{quality}%</span>
                          </div>
                          <input
                            type="range"
                            min={1}
                            max={100}
                            value={quality}
                            onChange={(e) => setQuality(Number(e.target.value))}
                            className="w-full accent-primary"
                          />
                        </div>
                        <div className="grid grid-cols-2 gap-2">
                          <div>
                            <label className="text-[11px] text-muted-foreground">
                              Ancho máx. (px)
                            </label>
                            <input
                              type="number"
                              min={1}
                              value={width}
                              onChange={(e) => setWidth(e.target.value)}
                              placeholder="Original"
                              className="w-full mt-0.5 rounded-lg border bg-background px-2.5 py-1.5"
                            />
                          </div>
                          <div>
                            <label className="text-[11px] text-muted-foreground">
                              Alto máx. (px)
                            </label>
                            <input
                              type="number"
                              min={1}
                              value={height}
                              onChange={(e) => setHeight(e.target.value)}
                              placeholder="Original"
                              className="w-full mt-0.5 rounded-lg border bg-background px-2.5 py-1.5"
                            />
                          </div>
                        </div>
                        <label className="flex items-center gap-2 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={stripExif}
                            onChange={(e) => setStripExif(e.target.checked)}
                            className="rounded border"
                          />
                          <span>Eliminar metadatos EXIF</span>
                        </label>
                      </>
                    )}

                    {category === 'pdf' && (
                      <>
                        <div className="grid grid-cols-2 gap-2">
                          <div>
                            <label className="text-[11px] text-muted-foreground">
                              Resolución (DPI)
                            </label>
                            <input
                              type="number"
                              min={36}
                              max={600}
                              value={dpi}
                              onChange={(e) => setDpi(Number(e.target.value) || 150)}
                              className="w-full mt-0.5 rounded-lg border bg-background px-2.5 py-1.5"
                            />
                          </div>
                          <div>
                            <label className="text-[11px] text-muted-foreground">
                              Rango de páginas
                            </label>
                            <input
                              type="text"
                              value={pageRange}
                              onChange={(e) => setPageRange(e.target.value)}
                              placeholder="Ej: 1-3, 5"
                              className="w-full mt-0.5 rounded-lg border bg-background px-2.5 py-1.5"
                            />
                          </div>
                        </div>
                      </>
                    )}

                    {category === 'video' && (
                      <>
                        <div className="grid grid-cols-2 gap-2">
                          <div>
                            <label className="text-[11px] text-muted-foreground">
                              Resolución
                            </label>
                            <select
                              value={resolution}
                              onChange={(e) =>
                                setResolution(
                                  e.target.value as
                                    | 'original'
                                    | '1080p'
                                    | '720p'
                                    | '480p'
                                    | '360p'
                                )
                              }
                              className="w-full mt-0.5 rounded-lg border bg-background px-2.5 py-1.5"
                            >
                              <option value="original">Original</option>
                              <option value="1080p">1080p</option>
                              <option value="720p">720p</option>
                              <option value="480p">480p</option>
                              <option value="360p">360p</option>
                            </select>
                          </div>
                          <div>
                            <label className="text-[11px] text-muted-foreground">
                              Calidad CRF ({crf})
                            </label>
                            <input
                              type="range"
                              min={0}
                              max={51}
                              value={crf}
                              onChange={(e) => setCrf(Number(e.target.value))}
                              className="w-full mt-2 accent-primary"
                            />
                          </div>
                        </div>
                        <div className="grid grid-cols-2 gap-2">
                          <div>
                            <label className="text-[11px] text-muted-foreground">
                              Inicio (HH:MM:SS)
                            </label>
                            <input
                              type="text"
                              value={startTime}
                              onChange={(e) => setStartTime(e.target.value)}
                              placeholder="00:00:00"
                              className="w-full mt-0.5 rounded-lg border bg-background px-2.5 py-1.5"
                            />
                          </div>
                          <div>
                            <label className="text-[11px] text-muted-foreground">
                              Fin (HH:MM:SS)
                            </label>
                            <input
                              type="text"
                              value={endTime}
                              onChange={(e) => setEndTime(e.target.value)}
                              placeholder="00:01:30"
                              className="w-full mt-0.5 rounded-lg border bg-background px-2.5 py-1.5"
                            />
                          </div>
                        </div>
                        <label className="flex items-center gap-2 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={removeAudio}
                            onChange={(e) => setRemoveAudio(e.target.checked)}
                            className="rounded border"
                          />
                          <span>Eliminar pista de audio</span>
                        </label>
                      </>
                    )}

                    {category === 'audio' && (
                      <>
                        <div>
                          <label className="text-[11px] text-muted-foreground">Bitrate</label>
                          <select
                            value={bitrate}
                            onChange={(e) => setBitrate(e.target.value)}
                            className="w-full mt-0.5 rounded-lg border bg-background px-2.5 py-1.5"
                          >
                            <option value="128k">128 kbps</option>
                            <option value="192k">192 kbps</option>
                            <option value="256k">256 kbps</option>
                            <option value="320k">320 kbps</option>
                          </select>
                        </div>
                        <div className="grid grid-cols-2 gap-2">
                          <div>
                            <label className="text-[11px] text-muted-foreground">
                              Inicio (HH:MM:SS)
                            </label>
                            <input
                              type="text"
                              value={startTime}
                              onChange={(e) => setStartTime(e.target.value)}
                              placeholder="00:00:00"
                              className="w-full mt-0.5 rounded-lg border bg-background px-2.5 py-1.5"
                            />
                          </div>
                          <div>
                            <label className="text-[11px] text-muted-foreground">
                              Fin (HH:MM:SS)
                            </label>
                            <input
                              type="text"
                              value={endTime}
                              onChange={(e) => setEndTime(e.target.value)}
                              placeholder="00:01:30"
                              className="w-full mt-0.5 rounded-lg border bg-background px-2.5 py-1.5"
                            />
                          </div>
                        </div>
                      </>
                    )}
                  </div>
                )}
              </div>
            )}

            <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => onOpenChange(false)}
                className="px-4 py-2 rounded-xl border text-xs font-medium hover:bg-accent"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={submitting || !targetFormat || (isSameFormat(targetFormat) && !hasOptimizationChanges)}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-primary text-primary-foreground text-xs font-semibold hover:opacity-95 disabled:opacity-50"
              >
                {submitting ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="w-3.5 h-3.5" />
                )}
                Iniciar conversión
              </button>
            </div>
          </form>
        )}
      </Dialog>

      <DestinationModal
        open={destPickerOpen}
        onOpenChange={setDestPickerOpen}
        mode="copy"
        excludedNodeIds={[]}
        initialSpaceId={targetSpaceId ?? currentSpaceId}
        onConfirm={async (spId, parentId) => {
          setTargetSpaceId(spId);
          setTargetParentId(parentId);
        }}
      />
    </>
  );
};
