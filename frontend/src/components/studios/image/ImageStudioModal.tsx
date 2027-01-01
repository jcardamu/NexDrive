import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import Cropper, { type Area, type Point } from 'react-easy-crop';
import {
  Check,
  Crop,
  Eye,
  FlipHorizontal2,
  FlipVertical2,
  Layers,
  Loader2,
  RotateCcw,
  RotateCw,
  Save,
  CopyPlus,
  SlidersHorizontal,
  Sparkles,
  X,
} from 'lucide-react';
import { fetchAuthenticatedBlob, clearStreamTicketCache } from '@/lib/authenticatedMedia';
import { formatBytes, getFileExtension } from '@/lib/format';
import { ToggleSwitch } from '@/components/ui/ToggleSwitch';
import { BackgroundStudioWorkspace } from './bg/BackgroundStudioWorkspace';
import type { BgExportResult } from './bg/types';
import type { DriveNode, PluginContext } from '@/plugins/types';

export type CropAspectPreset = 'free' | '1:1' | '16:9' | '4:3' | '3:2';
export type ExportFormatOption = 'original' | 'image/webp' | 'image/jpeg' | 'image/png';

interface ImageAdjustments {
  brightness: number; // 50..150 (100 default)
  contrast: number; // 50..150 (100 default)
  saturation: number; // 0..200 (100 default)
  blur: number; // 0..10 px
  sharpen: number; // 0..100
  grayscale: boolean;
  sepia: boolean;
}

const DEFAULT_ADJUSTMENTS: ImageAdjustments = {
  brightness: 100,
  contrast: 100,
  saturation: 100,
  blur: 0,
  sharpen: 0,
  grayscale: false,
  sepia: false,
};

const ASPECT_RATIOS: Record<Exclude<CropAspectPreset, 'free'>, number> = {
  '1:1': 1,
  '16:9': 16 / 9,
  '4:3': 4 / 3,
  '3:2': 3 / 2,
};

interface NormalizedRect {
  x: number; // 0..1
  y: number; // 0..1
  w: number; // 0..1
  h: number; // 0..1
}

function resolveOutputMime(format: ExportFormatOption, originalMime: string, name: string): string {
  if (format !== 'original') return format;
  const m = (originalMime || '').toLowerCase();
  if (m === 'image/jpeg' || m === 'image/jpg') return 'image/jpeg';
  if (m === 'image/webp') return 'image/webp';
  if (m === 'image/png') return 'image/png';
  const ext = getFileExtension(name);
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  return 'image/png';
}

function extForMime(mime: string): string {
  if (mime === 'image/jpeg') return '.jpg';
  if (mime === 'image/webp') return '.webp';
  return '.png';
}

function buildCopyFilename(
  originalName: string,
  targetMime: string,
  suffix = '_editado'
): string {
  const ext = getFileExtension(originalName);
  const stem = ext ? originalName.slice(0, -ext.length) : originalName;
  return `${stem}${suffix}${extForMime(targetMime)}`;
}

function applySharpenFilter(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  amount: number
) {
  if (amount <= 0 || width < 3 || height < 3) return;
  const strength = Math.min(1, amount / 100) * 0.8;
  const imgData = ctx.getImageData(0, 0, width, height);
  const src = imgData.data;
  const copy = new Uint8ClampedArray(src);
  const w4 = width * 4;
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * w4 + x * 4;
      for (let c = 0; c < 3; c++) {
        const center = copy[i + c] * 5;
        const neighbors =
          copy[i - 4 + c] +
          copy[i + 4 + c] +
          copy[i - w4 + c] +
          copy[i + w4 + c];
        const sharp = center - neighbors;
        src[i + c] = Math.max(
          0,
          Math.min(255, copy[i + c] * (1 - strength) + sharp * strength)
        );
      }
    }
  }
  ctx.putImageData(imgData, 0, 0);
}

function renderTransformedSource(
  img: HTMLImageElement,
  rotate90: number,
  straighten: number,
  flipH: boolean,
  flipV: boolean
): HTMLCanvasElement {
  const totalDeg = rotate90 + straighten;
  const rad = (totalDeg * Math.PI) / 180;
  const sin = Math.abs(Math.sin(rad));
  const cos = Math.abs(Math.cos(rad));
  const w = img.naturalWidth;
  const h = img.naturalHeight;
  const outW = Math.max(1, Math.round(w * cos + h * sin));
  const outH = Math.max(1, Math.round(w * sin + h * cos));

  const canvas = document.createElement('canvas');
  canvas.width = outW;
  canvas.height = outH;
  const c = canvas.getContext('2d');
  if (!c) return canvas;

  c.translate(outW / 2, outH / 2);
  c.rotate(rad);
  c.scale(flipH ? -1 : 1, flipV ? -1 : 1);
  c.drawImage(img, -w / 2, -h / 2);
  return canvas;
}

export interface ImageStudioModalProps {
  node: DriveNode;
  inlineUrl: string;
  ctx: PluginContext;
  canEdit: boolean;
  initialTab?: 'crop' | 'adjust' | 'resize' | 'background';
  autoExtractBackground?: boolean;
  onClose: () => void;
}

export const ImageStudioModal: React.FC<ImageStudioModalProps> = ({
  node,
  inlineUrl,
  ctx,
  canEdit,
  initialTab = 'adjust',
  autoExtractBackground = false,
  onClose,
}) => {
  const queryClient = useQueryClient();

  useEffect(() => {
    window.dispatchEvent(new CustomEvent('nexdrive:studio-overlay', { detail: { open: true } }));
    return () => {
      window.dispatchEvent(new CustomEvent('nexdrive:studio-overlay', { detail: { open: false } }));
    };
  }, []);

  const [imgEl, setImgEl] = useState<HTMLImageElement | null>(null);
  const [transformedUrl, setTransformedUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Transform state
  const [rotate90, setRotate90] = useState(0);
  const [straighten, setStraighten] = useState(0);
  const [flipH, setFlipH] = useState(false);
  const [flipV, setFlipV] = useState(false);

  // Crop / Studio tab state
  const [activeTab, setActiveTab] = useState<'crop' | 'adjust' | 'resize' | 'background'>(
    initialTab
  );
  const [bgExport, setBgExport] = useState<BgExportResult | null>(null);
  const [bgDirty, setBgDirty] = useState(false);
  const [aspectPreset, setAspectPreset] = useState<CropAspectPreset>('free');
  const [freeCrop, setFreeCrop] = useState<NormalizedRect>({ x: 0, y: 0, w: 1, h: 1 });
  const [easyCrop, setEasyCrop] = useState<Point>({ x: 0, y: 0 });
  const [easyZoom, setEasyZoom] = useState(1);
  const [easyCropPixels, setEasyCropPixels] = useState<Area | null>(null);
  const [appliedCropPixels, setAppliedCropPixels] = useState<Area | null>(null);

  // Resize state
  const [resizeWidth, setResizeWidth] = useState(0);
  const [resizeHeight, setResizeHeight] = useState(0);
  const [lockAspect, setLockAspect] = useState(true);
  const [customResized, setCustomResized] = useState(false);

  // Adjustments state
  const [adj, setAdj] = useState<ImageAdjustments>(DEFAULT_ADJUSTMENTS);
  const [showOriginal, setShowOriginal] = useState(false);

  // Export state
  const [exportFormat, setExportFormat] = useState<ExportFormatOption>('original');
  const [quality, setQuality] = useState(90);
  const [estimatedBytes, setEstimatedBytes] = useState<number | null>(null);
  const [estimating, setEstimating] = useState(false);
  const [saving, setSaving] = useState(false);
  const [copyFilename, setCopyFilename] = useState(() =>
    buildCopyFilename(node.name, resolveOutputMime('original', node.mime_type, node.name))
  );

  const previewCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const freeCropImgRef = useRef<HTMLImageElement | null>(null);
  const dragOpRef = useRef<{
    type: 'move' | 'nw' | 'ne' | 'sw' | 'se';
    startX: number;
    startY: number;
    orig: NormalizedRect;
    bounds: DOMRect;
  } | null>(null);

  // Load source image safely into memory via Blob URL
  useEffect(() => {
    let cancelled = false;
    let objUrl: string | null = null;
    setLoading(true);
    setLoadError(null);

    const controller = new AbortController();
    fetchAuthenticatedBlob(inlineUrl, controller.signal)
      .then(({ blob }) => {
        if (cancelled) return;
        objUrl = URL.createObjectURL(blob);
        const image = new Image();
        image.onload = () => {
          if (cancelled) return;
          setImgEl(image);
          setResizeWidth(image.naturalWidth);
          setResizeHeight(image.naturalHeight);
          setLoading(false);
        };
        image.onerror = () => {
          if (cancelled) return;
          setLoadError('No se pudo decodificar la imagen');
          setLoading(false);
        };
        image.src = objUrl;
      })
      .catch((err) => {
        if (cancelled || (err instanceof DOMException && err.name === 'AbortError')) return;
        setLoadError(err instanceof Error ? err.message : 'Error cargando imagen');
        setLoading(false);
      });

    return () => {
      cancelled = true;
      controller.abort();
      if (objUrl) URL.revokeObjectURL(objUrl);
    };
  }, [inlineUrl]);

  // Transformed canvas (rotate + flip)
  const transformedCanvas = useMemo(() => {
    if (!imgEl) return null;
    return renderTransformedSource(imgEl, rotate90, straighten, flipH, flipV);
  }, [imgEl, rotate90, straighten, flipH, flipV]);

  useEffect(() => {
    if (!transformedCanvas) {
      setTransformedUrl(null);
      return;
    }
    const url = transformedCanvas.toDataURL('image/png');
    setTransformedUrl(url);
  }, [transformedCanvas]);

  // Compute active crop rectangle in pixels relative to transformedCanvas
  const activeCropBox = useMemo<Area | null>(() => {
    if (!transformedCanvas) return null;
    if (aspectPreset !== 'free') {
      const box = appliedCropPixels ?? easyCropPixels;
      if (box) {
        return {
          x: Math.max(0, Math.min(transformedCanvas.width - 1, box.x)),
          y: Math.max(0, Math.min(transformedCanvas.height - 1, box.y)),
          width: Math.max(1, Math.min(transformedCanvas.width, box.width)),
          height: Math.max(1, Math.min(transformedCanvas.height, box.height)),
        };
      }
    }
    return {
      x: Math.round(freeCrop.x * transformedCanvas.width),
      y: Math.round(freeCrop.y * transformedCanvas.height),
      width: Math.max(1, Math.round(freeCrop.w * transformedCanvas.width)),
      height: Math.max(1, Math.round(freeCrop.h * transformedCanvas.height)),
    };
  }, [transformedCanvas, appliedCropPixels, easyCropPixels, aspectPreset, freeCrop]);

  // Sync resize dimensions when crop or rotation changes unless user set custom pixel dimensions
  const syncResizeToCrop = useCallback(
    (crop: Area) => {
      setResizeWidth(Math.max(1, Math.round(crop.width)));
      setResizeHeight(Math.max(1, Math.round(crop.height)));
    },
    []
  );

  useEffect(() => {
    if (!customResized && activeCropBox) {
      syncResizeToCrop(activeCropBox);
    }
  }, [customResized, activeCropBox, syncResizeToCrop]);

  // Build final output canvas at target resizeWidth x resizeHeight (or Background IA output)
  const renderOutputCanvas = useCallback(
    (maxDimension?: number, ignoreShowOriginal = false): HTMLCanvasElement | null => {
      if (!imgEl || !transformedCanvas || !activeCropBox) return null;

      if (showOriginal && !ignoreShowOriginal) {
        const c = document.createElement('canvas');
        const scale =
          maxDimension && Math.max(imgEl.naturalWidth, imgEl.naturalHeight) > maxDimension
            ? maxDimension / Math.max(imgEl.naturalWidth, imgEl.naturalHeight)
            : 1;
        c.width = Math.max(1, Math.round(imgEl.naturalWidth * scale));
        c.height = Math.max(1, Math.round(imgEl.naturalHeight * scale));
        const g = c.getContext('2d');
        g?.drawImage(imgEl, 0, 0, c.width, c.height);
        return c;
      }

      if (bgExport?.isActive) {
        const bgCanvas = bgExport.renderFullCanvas();
        if (bgCanvas) {
          const targetW = bgCanvas.width;
          const targetH = bgCanvas.height;
          const scale =
            maxDimension && Math.max(targetW, targetH) > maxDimension
              ? maxDimension / Math.max(targetW, targetH)
              : 1;
          const outW = Math.max(1, Math.round(targetW * scale));
          const outH = Math.max(1, Math.round(targetH * scale));
          const out = document.createElement('canvas');
          out.width = outW;
          out.height = outH;
          const g = out.getContext('2d');
          if (!g) return bgCanvas;
          const resolvedMime = resolveOutputMime(exportFormat, node.mime_type, node.name);
          const effectiveMime =
            bgExport.hasTransparency && exportFormat === 'original' && resolvedMime === 'image/jpeg'
              ? 'image/png'
              : resolvedMime;
          if (effectiveMime === 'image/jpeg' && bgExport.hasTransparency) {
            g.fillStyle = bgExport.fallbackFillColor || '#FFFFFF';
            g.fillRect(0, 0, outW, outH);
          }
          g.drawImage(bgCanvas, 0, 0, outW, outH);
          return out;
        }
      }

      const targetW = Math.max(1, resizeWidth || activeCropBox.width);
      const targetH = Math.max(1, resizeHeight || activeCropBox.height);
      const scale =
        maxDimension && Math.max(targetW, targetH) > maxDimension
          ? maxDimension / Math.max(targetW, targetH)
          : 1;
      const outW = Math.max(1, Math.round(targetW * scale));
      const outH = Math.max(1, Math.round(targetH * scale));

      const out = document.createElement('canvas');
      out.width = outW;
      out.height = outH;
      const g = out.getContext('2d');
      if (!g) return out;

      const filterParts = [
        `brightness(${adj.brightness}%)`,
        `contrast(${adj.contrast}%)`,
        `saturate(${adj.saturation}%)`,
      ];
      if (adj.blur > 0) filterParts.push(`blur(${(adj.blur * scale).toFixed(2)}px)`);
      if (adj.grayscale) filterParts.push('grayscale(100%)');
      if (adj.sepia) filterParts.push('sepia(100%)');
      g.filter = filterParts.join(' ');

      g.drawImage(
        transformedCanvas,
        activeCropBox.x,
        activeCropBox.y,
        activeCropBox.width,
        activeCropBox.height,
        0,
        0,
        outW,
        outH
      );
      g.filter = 'none';

      if (adj.sharpen > 0) {
        applySharpenFilter(g, outW, outH, adj.sharpen);
      }
      return out;
    },
    [
      imgEl,
      transformedCanvas,
      activeCropBox,
      showOriginal,
      bgExport,
      exportFormat,
      node.mime_type,
      node.name,
      resizeWidth,
      resizeHeight,
      adj,
    ]
  );

  // Draw live preview canvas
  useEffect(() => {
    if (activeTab === 'crop' || activeTab === 'background') return;
    const canvas = previewCanvasRef.current;
    if (!canvas) return;
    const rendered = renderOutputCanvas(1200);
    if (!rendered) return;
    canvas.width = rendered.width;
    canvas.height = rendered.height;
    const g = canvas.getContext('2d');
    g?.clearRect(0, 0, canvas.width, canvas.height);
    g?.drawImage(rendered, 0, 0);
  }, [activeTab, renderOutputCanvas]);

  const rawTargetMime = resolveOutputMime(exportFormat, node.mime_type, node.name);
  const bgActive = Boolean(bgExport?.isActive || bgDirty || activeTab === 'background');
  const jpegTransparencyWarning = Boolean(
    bgExport?.isActive && bgExport.hasTransparency && rawTargetMime === 'image/jpeg'
  );
  // When saving a copy from original JPEG with transparency, default to PNG to keep alpha
  const targetMime = rawTargetMime;
  const copyTargetMime =
    bgExport?.isActive && bgExport.hasTransparency && exportFormat === 'original' && rawTargetMime === 'image/jpeg'
      ? 'image/png'
      : rawTargetMime;

  const isModified = useMemo(() => {
    if (!imgEl) return false;
    if (bgDirty || bgExport?.isActive) return true;
    const cropChanged =
      Boolean(appliedCropPixels) ||
      freeCrop.x > 0.001 ||
      freeCrop.y > 0.001 ||
      freeCrop.w < 0.999 ||
      freeCrop.h < 0.999;
    const transformChanged = rotate90 !== 0 || straighten !== 0 || flipH || flipV;
    const resizeChanged =
      customResized &&
      (resizeWidth !== imgEl.naturalWidth || resizeHeight !== imgEl.naturalHeight);
    const adjChanged =
      adj.brightness !== DEFAULT_ADJUSTMENTS.brightness ||
      adj.contrast !== DEFAULT_ADJUSTMENTS.contrast ||
      adj.saturation !== DEFAULT_ADJUSTMENTS.saturation ||
      adj.blur !== DEFAULT_ADJUSTMENTS.blur ||
      adj.sharpen !== DEFAULT_ADJUSTMENTS.sharpen ||
      adj.grayscale !== DEFAULT_ADJUSTMENTS.grayscale ||
      adj.sepia !== DEFAULT_ADJUSTMENTS.sepia;
    const formatChanged = exportFormat !== 'original' || (targetMime !== 'image/png' && quality !== 90);
    return cropChanged || transformChanged || resizeChanged || adjChanged || formatChanged;
  }, [imgEl, bgDirty, bgExport, appliedCropPixels, freeCrop, rotate90, straighten, flipH, flipV, customResized, resizeWidth, resizeHeight, adj, exportFormat, targetMime, quality]);

  useEffect(() => {
    const suffix = bgActive ? '_sin_fondo' : '_editado';
    setCopyFilename(buildCopyFilename(node.name, copyTargetMime, suffix));
  }, [node.name, copyTargetMime, bgActive]);

  // Live debounced size estimator (shows real node.size_bytes when unmodified)
  useEffect(() => {
    if (!imgEl || loading) return;
    if (!isModified) {
      setEstimatedBytes(node.size_bytes);
      setEstimating(false);
      return;
    }
    setEstimating(true);
    const timer = window.setTimeout(() => {
      const full = renderOutputCanvas(undefined, true);
      if (!full) {
        setEstimating(false);
        return;
      }
      full.toBlob(
        (blob) => {
          setEstimatedBytes(blob ? blob.size : null);
          setEstimating(false);
        },
        targetMime,
        targetMime === 'image/png' ? undefined : quality / 100
      );
    }, 260);
    return () => window.clearTimeout(timer);
  }, [imgEl, loading, isModified, node.size_bytes, renderOutputCanvas, targetMime, quality]);

  // Freeform crop pointer handlers (touch + mouse)
  useEffect(() => {
    const onMove = (ev: PointerEvent) => {
      const op = dragOpRef.current;
      if (!op) return;
      const dx = (ev.clientX - op.startX) / Math.max(1, op.bounds.width);
      const dy = (ev.clientY - op.startY) / Math.max(1, op.bounds.height);
      const minSize = 0.05;
      const o = op.orig;

      if (op.type === 'move') {
        const nx = Math.max(0, Math.min(1 - o.w, o.x + dx));
        const ny = Math.max(0, Math.min(1 - o.h, o.y + dy));
        setFreeCrop({ ...o, x: nx, y: ny });
      } else if (op.type === 'nw') {
        const nx = Math.max(0, Math.min(o.x + o.w - minSize, o.x + dx));
        const ny = Math.max(0, Math.min(o.y + o.h - minSize, o.y + dy));
        setFreeCrop({ x: nx, y: ny, w: o.x + o.w - nx, h: o.y + o.h - ny });
      } else if (op.type === 'ne') {
        const ny = Math.max(0, Math.min(o.y + o.h - minSize, o.y + dy));
        const nw = Math.max(minSize, Math.min(1 - o.x, o.w + dx));
        setFreeCrop({ x: o.x, y: ny, w: nw, h: o.y + o.h - ny });
      } else if (op.type === 'sw') {
        const nx = Math.max(0, Math.min(o.x + o.w - minSize, o.x + dx));
        const nh = Math.max(minSize, Math.min(1 - o.y, o.h + dy));
        setFreeCrop({ x: nx, y: o.y, w: o.x + o.w - nx, h: nh });
      } else if (op.type === 'se') {
        const nw = Math.max(minSize, Math.min(1 - o.x, o.w + dx));
        const nh = Math.max(minSize, Math.min(1 - o.y, o.h + dy));
        setFreeCrop({ x: o.x, y: o.y, w: nw, h: nh });
      }
    };
    const onUp = () => {
      dragOpRef.current = null;
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
  }, []);

  const handleApplyCrop = () => {
    setCustomResized(false);
    if (aspectPreset !== 'free' && easyCropPixels) {
      setAppliedCropPixels(easyCropPixels);
      syncResizeToCrop(easyCropPixels);
    } else if (transformedCanvas) {
      const px: Area = {
        x: Math.round(freeCrop.x * transformedCanvas.width),
        y: Math.round(freeCrop.y * transformedCanvas.height),
        width: Math.max(1, Math.round(freeCrop.w * transformedCanvas.width)),
        height: Math.max(1, Math.round(freeCrop.h * transformedCanvas.height)),
      };
      syncResizeToCrop(px);
    }
    setActiveTab('adjust');
    ctx.toast('Recorte aplicado', 'info');
  };

  const handleResetAll = () => {
    setRotate90(0);
    setStraighten(0);
    setFlipH(false);
    setFlipV(false);
    setAspectPreset('free');
    setFreeCrop({ x: 0, y: 0, w: 1, h: 1 });
    setAppliedCropPixels(null);
    setCustomResized(false);
    setShowOriginal(false);
    setAdj(DEFAULT_ADJUSTMENTS);
    if (imgEl) {
      setResizeWidth(imgEl.naturalWidth);
      setResizeHeight(imgEl.naturalHeight);
    }
  };

  const exportFinalBlob = (mimeOverride?: string): Promise<Blob> =>
    new Promise((resolve, reject) => {
      const mime = mimeOverride ?? targetMime;
      const baseCanvas = renderOutputCanvas(undefined, true);
      if (!baseCanvas) {
        reject(new Error('No se pudo generar la imagen'));
        return;
      }
      let canvas = baseCanvas;
      if (mime === 'image/jpeg' && bgExport?.isActive && bgExport.hasTransparency) {
        const filled = document.createElement('canvas');
        filled.width = baseCanvas.width;
        filled.height = baseCanvas.height;
        const g = filled.getContext('2d');
        if (g) {
          g.fillStyle = bgExport.fallbackFillColor || '#FFFFFF';
          g.fillRect(0, 0, filled.width, filled.height);
          g.drawImage(baseCanvas, 0, 0);
          canvas = filled;
        }
      }
      canvas.toBlob(
        (blob) => {
          if (!blob) reject(new Error('Error codificando la imagen'));
          else resolve(blob);
        },
        mime,
        mime === 'image/png' ? undefined : quality / 100
      );
    });

  const handleRequestClose = () => {
    if (isModified && !saving) {
      const ok = window.confirm('Tienes cambios sin guardar en la imagen. ¿Descartar y cerrar?');
      if (!ok) return;
    }
    onClose();
  };

  const handleSave = async (mode: 'new_version' | 'copy') => {
    if (!canEdit && mode === 'new_version') return;
    setSaving(true);
    try {
      const chosenMime = mode === 'copy' ? copyTargetMime : targetMime;
      const blob = await exportFinalBlob(chosenMime);
      if (mode === 'new_version') {
        const updated = await ctx.saveNodeContent(node, blob, {
          conflictStrategy: 'replace',
          mimeType: chosenMime,
        });
        clearStreamTicketCache();
        if (updated) {
          ctx.onNodeUpdated?.({
            ...updated,
            updated_at: new Date().toISOString(),
          });
        }
        void queryClient.invalidateQueries({ queryKey: ['nodes'] });
        void queryClient.invalidateQueries({ queryKey: ['spaces'] });
        void queryClient.invalidateQueries({ queryKey: ['storage-analytics'] });
        window.setTimeout(() => {
          void queryClient.invalidateQueries({ queryKey: ['nodes'] });
        }, 1200);
        ctx.toast(
          jpegTransparencyWarning
            ? 'Nueva versión JPG guardada (fondo transparente rellenado con color sólido)'
            : 'Nueva versión de imagen guardada',
          'success'
        );
      } else {
        const finalName =
          copyFilename.trim() ||
          buildCopyFilename(node.name, chosenMime, bgActive ? '_sin_fondo' : '_editado');
        await ctx.saveNodeContent(node, blob, {
          conflictStrategy: 'rename',
          filename: finalName,
          mimeType: chosenMime,
        });
        clearStreamTicketCache();
        void queryClient.invalidateQueries({ queryKey: ['nodes'] });
        ctx.toast(`Copia "${finalName}" guardada`, 'success');
      }
      onClose();
    } catch (err) {
      ctx.toast(err instanceof Error ? err.message : 'Error guardando imagen', 'error');
    } finally {
      setSaving(false);
    }
  };

  const cropRatio = activeCropBox ? activeCropBox.width / Math.max(1, activeCropBox.height) : 1;

  const studioTabBar = (
    <div className="grid grid-cols-4 border-b text-[11px] font-medium shrink-0">
      <button
        type="button"
        onClick={() => setActiveTab('crop')}
        className={`px-1 py-2.5 flex items-center justify-center gap-1 border-b-2 whitespace-nowrap min-w-0 ${
          activeTab === 'crop'
            ? 'border-primary text-primary'
            : 'border-transparent text-muted-foreground hover:text-foreground'
        }`}
      >
        <Crop className="w-3.5 h-3.5 shrink-0" />
        <span className="truncate">Recorte</span>
      </button>
      <button
        type="button"
        onClick={() => setActiveTab('adjust')}
        className={`px-1 py-2.5 flex items-center justify-center gap-1 border-b-2 whitespace-nowrap min-w-0 ${
          activeTab === 'adjust'
            ? 'border-primary text-primary'
            : 'border-transparent text-muted-foreground hover:text-foreground'
        }`}
      >
        <SlidersHorizontal className="w-3.5 h-3.5 shrink-0" />
        <span className="truncate">Ajustes</span>
      </button>
      <button
        type="button"
        onClick={() => setActiveTab('resize')}
        className={`px-1 py-2.5 flex items-center justify-center gap-1 border-b-2 whitespace-nowrap min-w-0 ${
          activeTab === 'resize'
            ? 'border-primary text-primary'
            : 'border-transparent text-muted-foreground hover:text-foreground'
        }`}
        title="Tamaño y exportar"
      >
        <Sparkles className="w-3.5 h-3.5 shrink-0" />
        <span className="truncate">Tamaño</span>
      </button>
      <button
        type="button"
        data-testid="image-studio-tab-background"
        onClick={() => setActiveTab('background')}
        className={`px-1 py-2.5 flex items-center justify-center gap-1 border-b-2 whitespace-nowrap min-w-0 ${
          activeTab === 'background'
            ? 'border-primary text-primary'
            : 'border-transparent text-muted-foreground hover:text-foreground'
        }`}
        title="Eliminar o cambiar fondo con IA"
      >
        <Layers className="w-3.5 h-3.5 shrink-0" />
        <span className="truncate">Fondo IA</span>
      </button>
    </div>
  );

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-background text-foreground">
      {/* Top Header */}
      <header className="h-14 border-b bg-card px-2 sm:px-4 flex items-center justify-between gap-1.5 sm:gap-3 shrink-0">
        <div className="flex items-center gap-1.5 sm:gap-3 min-w-0 flex-1">
          <button
            type="button"
            onClick={handleRequestClose}
            className="p-2 rounded-xl hover:bg-accent text-muted-foreground hover:text-foreground shrink-0 min-w-[36px] min-h-[36px] flex items-center justify-center"
            title="Cerrar estudio"
            aria-label="Cerrar estudio"
          >
            <X className="w-5 h-5" />
          </button>
          <div className="min-w-0">
            <h2 className="text-xs sm:text-sm font-semibold truncate">
              <span className="hidden sm:inline">Estudio de imagen — </span>
              {node.name}
            </h2>
            <p className="text-[11px] text-muted-foreground truncate">
              {imgEl ? `${imgEl.naturalWidth}×${imgEl.naturalHeight}` : 'Cargando...'}
              <span className="hidden sm:inline"> px</span> ·{' '}
              <span className="hidden sm:inline">Salida: </span>
              {resizeWidth}×{resizeHeight} px
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1 sm:gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setShowOriginal((v) => !v)}
            className={`hidden sm:inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-medium transition-colors shrink-0 ${
              showOriginal ? 'bg-primary text-primary-foreground border-primary' : 'hover:bg-accent'
            }`}
            title="Comparar Antes / Después"
          >
            <Eye className="w-3.5 h-3.5" />
            {showOriginal ? 'Viendo original' : 'Antes / Después'}
          </button>

          <button
            type="button"
            onClick={handleResetAll}
            className="p-2 sm:px-3 sm:py-1.5 rounded-xl border text-xs font-medium hover:bg-accent shrink-0 min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0 flex items-center justify-center"
            title="Restablecer"
            aria-label="Restablecer"
          >
            <RotateCcw className="w-4 h-4 sm:hidden" />
            <span className="hidden sm:inline">Restablecer</span>
          </button>

          <button
            type="button"
            disabled={saving || loading}
            onClick={() => void handleSave('copy')}
            className="inline-flex items-center justify-center gap-1.5 p-2 sm:px-3 sm:py-1.5 rounded-xl border text-xs font-medium hover:bg-accent disabled:opacity-50 shrink-0 min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0"
            title="Guardar copia"
            aria-label="Guardar copia"
          >
            <CopyPlus className="w-4 h-4 sm:w-3.5 sm:h-3.5 shrink-0" />
            <span className="hidden sm:inline">Guardar copia</span>
          </button>

          {canEdit && (
            <button
              type="button"
              disabled={saving || loading}
              onClick={() => void handleSave('new_version')}
              className="inline-flex items-center gap-1.5 px-2.5 sm:px-3.5 py-2 sm:py-1.5 rounded-xl bg-primary text-primary-foreground text-xs font-semibold hover:opacity-95 disabled:opacity-50 shrink-0 min-h-[36px]"
              title="Guardar versión"
            >
              {saving ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
              ) : (
                <Save className="w-3.5 h-3.5 shrink-0" />
              )}
              <span className="sm:hidden">Guardar</span>
              <span className="hidden sm:inline">Guardar versión</span>
            </button>
          )}
        </div>
      </header>

      {/* Main Workspace + Right Controls */}
      <div className="flex-1 min-h-0 flex flex-col md:flex-row">
        {activeTab === 'background' && !loading && !loadError ? (
          <BackgroundStudioWorkspace
            node={node}
            sourceImage={imgEl}
            autoExtract={autoExtractBackground}
            tabBar={studioTabBar}
            onExportChange={setBgExport}
            onDirtyChange={setBgDirty}
            onToast={(msg, variant) => ctx.toast(msg, variant)}
          />
        ) : (
        <>
        {/* Canvas Viewport */}
        <div className="flex-1 min-h-[44dvh] md:min-h-0 relative bg-neutral-950/90 flex items-center justify-center p-2 sm:p-4 md:p-6 overflow-hidden">
          {loading ? (
            <div className="flex items-center gap-2 text-sm text-white/70">
              <Loader2 className="w-5 h-5 animate-spin" /> Cargando imagen en estudio...
            </div>
          ) : loadError ? (
            <p className="text-sm text-destructive">{loadError}</p>
          ) : activeTab === 'crop' && transformedUrl ? (
            aspectPreset === 'free' ? (
              <div className="relative inline-block max-w-full max-h-full select-none touch-none">
                <img
                  ref={freeCropImgRef}
                  src={transformedUrl}
                  alt="Recorte libre"
                  className="max-h-[40dvh] md:max-h-[calc(100vh-12rem)] max-w-full object-contain rounded"
                  draggable={false}
                />
                <div
                  onPointerDown={(e) => {
                    const bounds = freeCropImgRef.current?.getBoundingClientRect();
                    if (!bounds) return;
                    dragOpRef.current = {
                      type: 'move',
                      startX: e.clientX,
                      startY: e.clientY,
                      orig: freeCrop,
                      bounds,
                    };
                  }}
                  style={{
                    left: `${freeCrop.x * 100}%`,
                    top: `${freeCrop.y * 100}%`,
                    width: `${freeCrop.w * 100}%`,
                    height: `${freeCrop.h * 100}%`,
                  }}
                  className="absolute border-2 border-primary bg-primary/10 cursor-move touch-none shadow-[0_0_0_9999px_rgba(0,0,0,0.55)]"
                >
                  {(['nw', 'ne', 'sw', 'se'] as const).map((corner) => (
                    <div
                      key={corner}
                      onPointerDown={(e) => {
                        e.stopPropagation();
                        const bounds = freeCropImgRef.current?.getBoundingClientRect();
                        if (!bounds) return;
                        dragOpRef.current = {
                          type: corner,
                          startX: e.clientX,
                          startY: e.clientY,
                          orig: freeCrop,
                          bounds,
                        };
                      }}
                      className={`absolute w-5 h-5 md:w-3.5 md:h-3.5 bg-white border-2 border-primary rounded-sm touch-none ${
                        corner === 'nw'
                          ? '-top-2.5 -left-2.5 md:-top-1.5 md:-left-1.5 cursor-nwse-resize'
                          : corner === 'ne'
                          ? '-top-2.5 -right-2.5 md:-top-1.5 md:-right-1.5 cursor-nesw-resize'
                          : corner === 'sw'
                          ? '-bottom-2.5 -left-2.5 md:-bottom-1.5 md:-left-1.5 cursor-nesw-resize'
                          : '-bottom-2.5 -right-2.5 md:-bottom-1.5 md:-right-1.5 cursor-nwse-resize'
                      }`}
                    />
                  ))}
                </div>
              </div>
            ) : (
              <div className="relative w-full h-full min-h-[40dvh]">
                <Cropper
                  image={transformedUrl}
                  crop={easyCrop}
                  zoom={easyZoom}
                  aspect={ASPECT_RATIOS[aspectPreset]}
                  onCropChange={setEasyCrop}
                  onZoomChange={setEasyZoom}
                  onCropComplete={(_, pixels) => setEasyCropPixels(pixels)}
                />
              </div>
            )
          ) : (
            <canvas
              ref={previewCanvasRef}
              className="max-w-full max-h-[40dvh] md:max-h-full object-contain rounded shadow-2xl bg-checkered"
            />
          )}
        </div>

        {/* Right Tool Sidebar (bottom pane on <md, right sidebar on md+) */}
        <aside className="w-full md:w-[348px] border-t md:border-t-0 md:border-l bg-card flex flex-col max-h-[46dvh] md:max-h-full shrink-0">
          {studioTabBar}

          <div className="flex-1 overflow-y-auto p-4 pb-24 space-y-5 text-xs">
            {/* Transform bar (always accessible) */}
            <div className="space-y-2">
              <span className="font-semibold text-[11px] uppercase tracking-wider text-muted-foreground">
                Transformación
              </span>
              <div className="grid grid-cols-4 gap-1.5">
                <button
                  type="button"
                  onClick={() => setRotate90((r) => (r - 90 + 360) % 360)}
                  className="flex flex-col items-center gap-1 py-2 rounded-xl border hover:bg-accent"
                  title="Rotar 90° izquierda"
                >
                  <RotateCcw className="w-4 h-4" />
                  <span className="text-[10px]">-90°</span>
                </button>
                <button
                  type="button"
                  onClick={() => setRotate90((r) => (r + 90) % 360)}
                  className="flex flex-col items-center gap-1 py-2 rounded-xl border hover:bg-accent"
                  title="Rotar 90° derecha"
                >
                  <RotateCw className="w-4 h-4" />
                  <span className="text-[10px]">+90°</span>
                </button>
                <button
                  type="button"
                  onClick={() => setFlipH((v) => !v)}
                  className={`flex flex-col items-center gap-1 py-2 rounded-xl border ${
                    flipH ? 'bg-primary/15 border-primary text-primary' : 'hover:bg-accent'
                  }`}
                  title="Voltear horizontal"
                >
                  <FlipHorizontal2 className="w-4 h-4" />
                  <span className="text-[10px]">Voltear H</span>
                </button>
                <button
                  type="button"
                  onClick={() => setFlipV((v) => !v)}
                  className={`flex flex-col items-center gap-1 py-2 rounded-xl border ${
                    flipV ? 'bg-primary/15 border-primary text-primary' : 'hover:bg-accent'
                  }`}
                  title="Voltear vertical"
                >
                  <FlipVertical2 className="w-4 h-4" />
                  <span className="text-[10px]">Voltear V</span>
                </button>
              </div>
              <div className="space-y-1 pt-1">
                <div className="flex justify-between">
                  <span>Enderezar</span>
                  <span className="tabular-nums font-medium">{straighten}°</span>
                </div>
                <input
                  type="range"
                  min={-45}
                  max={45}
                  step={1}
                  value={straighten}
                  onChange={(e) => setStraighten(Number(e.target.value))}
                  className="w-full accent-primary"
                />
              </div>
            </div>

            {activeTab === 'crop' && (
              <div className="space-y-3 border-t pt-4">
                <span className="font-semibold text-[11px] uppercase tracking-wider text-muted-foreground">
                  Proporción de recorte
                </span>
                <div className="grid grid-cols-3 gap-1.5">
                  {(['free', '1:1', '16:9', '4:3', '3:2'] as CropAspectPreset[]).map((p) => (
                    <button
                      key={p}
                      type="button"
                      onClick={() => {
                        setAspectPreset(p);
                        if (p === 'free') setAppliedCropPixels(null);
                      }}
                      className={`py-1.5 rounded-lg border font-medium ${
                        aspectPreset === p
                          ? 'bg-primary text-primary-foreground border-primary'
                          : 'hover:bg-accent'
                      }`}
                    >
                      {p === 'free' ? 'Libre' : p}
                    </button>
                  ))}
                </div>
                {aspectPreset !== 'free' && (
                  <div className="space-y-1">
                    <div className="flex justify-between">
                      <span>Zoom de recorte</span>
                      <span>{easyZoom.toFixed(1)}x</span>
                    </div>
                    <input
                      type="range"
                      min={1}
                      max={3}
                      step={0.1}
                      value={easyZoom}
                      onChange={(e) => setEasyZoom(Number(e.target.value))}
                      className="w-full accent-primary"
                    />
                  </div>
                )}
                <button
                  type="button"
                  onClick={handleApplyCrop}
                  className="w-full py-2 rounded-xl bg-primary text-primary-foreground font-semibold flex items-center justify-center gap-1.5"
                >
                  <Check className="w-4 h-4" /> Aplicar recorte
                </button>
              </div>
            )}

            {activeTab === 'adjust' && (
              <div className="space-y-3 border-t pt-4">
                <span className="font-semibold text-[11px] uppercase tracking-wider text-muted-foreground">
                  Ajustes de color y detalle
                </span>
                {(
                  [
                    { key: 'brightness', label: 'Brillo', min: 50, max: 150, unit: '%' },
                    { key: 'contrast', label: 'Contraste', min: 50, max: 150, unit: '%' },
                    { key: 'saturation', label: 'Saturación', min: 0, max: 200, unit: '%' },
                    { key: 'blur', label: 'Desenfoque', min: 0, max: 10, unit: 'px' },
                    { key: 'sharpen', label: 'Nitidez', min: 0, max: 100, unit: '%' },
                  ] as const
                ).map((item) => (
                  <div key={item.key} className="space-y-1">
                    <div className="flex justify-between">
                      <span>{item.label}</span>
                      <span className="tabular-nums font-medium">
                        {adj[item.key]}
                        {item.unit}
                      </span>
                    </div>
                    <input
                      type="range"
                      min={item.min}
                      max={item.max}
                      value={adj[item.key]}
                      onChange={(e) =>
                        setAdj((prev) => ({ ...prev, [item.key]: Number(e.target.value) }))
                      }
                      className="w-full accent-primary"
                    />
                  </div>
                ))}

                <div className="grid grid-cols-2 gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => setAdj((p) => ({ ...p, grayscale: !p.grayscale }))}
                    className={`py-2 rounded-xl border font-medium ${
                      adj.grayscale ? 'bg-primary text-primary-foreground border-primary' : 'hover:bg-accent'
                    }`}
                  >
                    Escala de grises
                  </button>
                  <button
                    type="button"
                    onClick={() => setAdj((p) => ({ ...p, sepia: !p.sepia }))}
                    className={`py-2 rounded-xl border font-medium ${
                      adj.sepia ? 'bg-primary text-primary-foreground border-primary' : 'hover:bg-accent'
                    }`}
                  >
                    Sepia
                  </button>
                </div>
              </div>
            )}

            {activeTab === 'resize' && (
              <div className="space-y-4 border-t pt-4">
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-[11px] uppercase tracking-wider text-muted-foreground">
                      Redimensionar (px)
                    </span>
                    <div className="flex items-center gap-1.5">
                      <span>Bloquear proporción</span>
                      <ToggleSwitch
                        size="sm"
                        checked={lockAspect}
                        onCheckedChange={setLockAspect}
                        aria-label="Bloquear proporción"
                      />
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="text-[11px] text-muted-foreground">Ancho</label>
                      <input
                        type="number"
                        min={1}
                        max={16384}
                        value={resizeWidth}
                        onChange={(e) => {
                          setCustomResized(true);
                          const w = Math.max(1, Number(e.target.value) || 1);
                          setResizeWidth(w);
                          if (lockAspect && cropRatio > 0) {
                            setResizeHeight(Math.max(1, Math.round(w / cropRatio)));
                          }
                        }}
                        className="w-full mt-0.5 rounded-lg border bg-background px-2.5 py-1.5 text-xs"
                      />
                    </div>
                    <div>
                      <label className="text-[11px] text-muted-foreground">Alto</label>
                      <input
                        type="number"
                        min={1}
                        max={16384}
                        value={resizeHeight}
                        onChange={(e) => {
                          setCustomResized(true);
                          const h = Math.max(1, Number(e.target.value) || 1);
                          setResizeHeight(h);
                          if (lockAspect && cropRatio > 0) {
                            setResizeWidth(Math.max(1, Math.round(h * cropRatio)));
                          }
                        }}
                        className="w-full mt-0.5 rounded-lg border bg-background px-2.5 py-1.5 text-xs"
                      />
                    </div>
                  </div>
                </div>

                <div className="space-y-2 border-t pt-3">
                  <span className="font-semibold text-[11px] uppercase tracking-wider text-muted-foreground">
                    Formato y exportación
                  </span>
                  <div className="grid grid-cols-4 gap-1">
                    {(
                      [
                        { id: 'original', label: 'Original' },
                        { id: 'image/webp', label: 'WebP' },
                        { id: 'image/jpeg', label: 'JPG' },
                        { id: 'image/png', label: 'PNG' },
                      ] as const
                    ).map((fmt) => (
                      <button
                        key={fmt.id}
                        type="button"
                        onClick={() => setExportFormat(fmt.id)}
                        className={`py-1.5 rounded-lg border font-medium ${
                          exportFormat === fmt.id
                            ? 'bg-primary text-primary-foreground border-primary'
                            : 'hover:bg-accent'
                        }`}
                      >
                        {fmt.label}
                      </button>
                    ))}
                  </div>

                  {targetMime !== 'image/png' && (
                    <div className="space-y-1 pt-1">
                      <div className="flex justify-between">
                        <span>Calidad</span>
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

                  <div className="space-y-1 pt-1">
                    <label className="text-[11px] text-muted-foreground">
                      Nombre al guardar como copia
                    </label>
                    <input
                      type="text"
                      value={copyFilename}
                      onChange={(e) => setCopyFilename(e.target.value)}
                      className="w-full rounded-lg border bg-background px-2.5 py-1.5 text-xs"
                    />
                  </div>
                </div>
              </div>
            )}

            {jpegTransparencyWarning && (
              <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-2.5 text-[11px] text-amber-800 dark:text-amber-200 leading-snug">
                JPG no admite transparencia. Al guardar como nueva versión se rellenará con fondo
                blanco/sólido. Para conservar transparencia, guarda como copia PNG o cambia el formato
                a PNG/WebP.
              </div>
            )}

            {/* Estimated Output Size Pill */}
            <div className="rounded-xl border bg-muted/40 p-3 space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">
                  {isModified ? 'Tamaño estimado' : 'Tamaño original'}
                  {isModified && targetMime === 'image/png' && (
                    <span className="ml-1 text-[10px] text-muted-foreground/80">
                      (sin compresión final)
                    </span>
                  )}
                </span>
                <span className="font-semibold tabular-nums">
                  {estimating ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin inline" />
                  ) : estimatedBytes !== null ? (
                    formatBytes(estimatedBytes)
                  ) : (
                    '—'
                  )}
                </span>
              </div>
              {isModified &&
                targetMime === 'image/png' &&
                estimatedBytes !== null &&
                node.size_bytes > 0 &&
                estimatedBytes > node.size_bytes * 1.5 && (
                  <p className="text-[10px] text-muted-foreground leading-snug">
                    El servidor aplicará compresión PNG sin pérdida al guardar.
                  </p>
                )}
            </div>
          </div>
        </aside>
        </>
        )}
      </div>
    </div>
  );
};
