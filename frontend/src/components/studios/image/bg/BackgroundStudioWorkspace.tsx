import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Brush,
  ChevronDown,
  ChevronRight,
  Eraser,
  FolderOpen,
  Hand,
  Image as ImageIcon,
  Layers,
  Loader2,
  Maximize2,
  Redo2,
  RotateCcw,
  Sparkles,
  SplitSquareVertical,
  Undo2,
  Upload,
  Wand2,
  ZoomIn,
  ZoomOut,
  Eye,
  AlertTriangle,
  SlidersHorizontal,
  Frame,
} from 'lucide-react';
import { api, ApiError } from '@/api/client';
import { fetchAuthenticatedBlob } from '@/lib/authenticatedMedia';
import { useCapabilitiesStore } from '@/stores/capabilitiesStore';
import { ToggleSwitch } from '@/components/ui/ToggleSwitch';
import { CloudNodePickerModal } from '@/components/studios/pdf/CloudNodePickerModal';
import type { BgRemoverProfile, DriveNode } from '@/types/api';
import { runLocalBrowserBgRemoval } from './browserFallback';
import {
  applyBrushStroke,
  applyMagicWand,
  applyManualPatch,
  composeToCanvas,
  computeRefinedMask,
  createManualLayer,
  snapshotManualPatch,
} from './maskEngine';
import {
  BG_PROFILE_OPTIONS,
  DEFAULT_AI_OPTIONS,
  DEFAULT_BACKGROUND,
  DEFAULT_BRUSH,
  DEFAULT_FRAMING,
  DEFAULT_REFINEMENT,
  DEFAULT_SHADOW,
  DEFAULT_STICKER,
  INSPECTION_VIEW_OPTIONS,
  SOLID_COLOR_PRESETS,
  type AiExtractionOptions,
  type AspectPreset,
  type BackgroundMode,
  type BackgroundSettings,
  type BgExportResult,
  type BrushSettings,
  type FramingSettings,
  type InspectionViewMode,
  type ManualLayerPatch,
  type MaskMetadata,
  type MaskRefinementSettings,
  type RetouchTool,
  type ShadowSettings,
  type ShadowType,
  type StickerSettings,
} from './types';

const MAX_UNDO_STEPS = 40;
const MAX_WORK_DIM = 1400;
const CHECKER_STYLE: React.CSSProperties = {
  backgroundImage:
    'linear-gradient(45deg, #cbd5e1 25%, transparent 25%), linear-gradient(-45deg, #cbd5e1 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #cbd5e1 75%), linear-gradient(-45deg, transparent 75%, #cbd5e1 75%)',
  backgroundSize: '16px 16px',
  backgroundPosition: '0 0, 0 8px, 8px -8px, -8px 0px',
  backgroundColor: '#f1f5f9',
};

type ControlSection = 'ai' | 'brush' | 'background' | 'finish';

export interface BackgroundStudioWorkspaceProps {
  node: DriveNode;
  sourceImage: HTMLImageElement | null;
  autoExtract?: boolean;
  /** Optional tab bar injected into top of the right sidebar (used by ImageStudioModal) */
  tabBar?: React.ReactNode;
  /** Notify parent when export/dirty state updates */
  onExportChange?: (api: BgExportResult) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onToast?: (msg: string, variant?: 'info' | 'success' | 'error') => void;
}

function createCanvasFromImage(img: HTMLImageElement, maxDim: number): {
  canvas: HTMLCanvasElement;
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
} {
  const natW = img.naturalWidth || img.width || 1;
  const natH = img.naturalHeight || img.height || 1;
  const scale = Math.max(natW, natH) > maxDim ? maxDim / Math.max(natW, natH) : 1;
  const width = Math.max(1, Math.round(natW * scale));
  const height = Math.max(1, Math.round(natH * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  let rgba = new Uint8ClampedArray(width * height * 4);
  if (ctx) {
    ctx.drawImage(img, 0, 0, width, height);
    try {
      rgba = ctx.getImageData(0, 0, width, height).data;
    } catch {
      // Fallback empty rgba in restricted headless environments
    }
  }
  return { canvas, rgba, width, height };
}

function extractMaskGrayscaleFromImage(
  img: HTMLImageElement,
  targetW: number,
  targetH: number
): Uint8ClampedArray {
  const c = document.createElement('canvas');
  c.width = targetW;
  c.height = targetH;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  const mask = new Uint8ClampedArray(targetW * targetH);
  if (!ctx) return mask;
  ctx.drawImage(img, 0, 0, targetW, targetH);
  try {
    const data = ctx.getImageData(0, 0, targetW, targetH).data;
    for (let i = 0; i < targetW * targetH; i++) {
      // Server returns grayscale PNG (R=G=B=alpha). If alpha channel itself carries mask, respect it.
      const idx = i * 4;
      const a = data[idx + 3];
      const lum = Math.round(data[idx] * 0.299 + data[idx + 1] * 0.587 + data[idx + 2] * 0.114);
      mask[i] = a < 255 && lum === 0 ? a : lum;
    }
  } catch {
    mask.fill(255);
  }
  return mask;
}

function upsampleMaskToSize(
  src: Uint8ClampedArray,
  sw: number,
  sh: number,
  dw: number,
  dh: number
): Uint8ClampedArray {
  if (sw === dw && sh === dh) return src;
  const dst = new Uint8ClampedArray(dw * dh);
  const xScale = (sw - 1) / Math.max(1, dw - 1);
  const yScale = (sh - 1) / Math.max(1, dh - 1);
  for (let y = 0; y < dh; y++) {
    const fy = y * yScale;
    const y0 = Math.floor(fy);
    const y1 = Math.min(sh - 1, y0 + 1);
    const wy = fy - y0;
    const wy0 = 1 - wy;
    const r0 = y0 * sw;
    const r1 = y1 * sw;
    const dRow = y * dw;
    for (let x = 0; x < dw; x++) {
      const fx = x * xScale;
      const x0 = Math.floor(fx);
      const x1 = Math.min(sw - 1, x0 + 1);
      const wx = fx - x0;
      const wx0 = 1 - wx;
      const top = src[r0 + x0] * wx0 + src[r0 + x1] * wx;
      const bot = src[r1 + x0] * wx0 + src[r1 + x1] * wx;
      dst[dRow + x] = Math.max(0, Math.min(255, Math.round(top * wy0 + bot * wy)));
    }
  }
  return dst;
}

function decodeBlobToImage(blob: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('No se pudo decodificar la imagen de máscara'));
    };
    img.src = url;
  });
}

function extractFallbackFlag(err: unknown): boolean | null {
  if (!(err instanceof ApiError) || !err.data || typeof err.data !== 'object') return null;
  const rec = err.data as Record<string, unknown>;
  return typeof rec.browser_fallback === 'boolean' ? rec.browser_fallback : null;
}

export const BackgroundStudioWorkspace: React.FC<BackgroundStudioWorkspaceProps> = ({
  node,
  sourceImage,
  autoExtract = false,
  tabBar,
  onExportChange,
  onDirtyChange,
  onToast,
}) => {
  const defaultProfile = useCapabilitiesStore((s) => s.bgRemoverDefaultProfile);
  const bgRemoverEnabled = useCapabilitiesStore((s) => s.bgRemoverEnabled);
  const bgRemoverServiceEnabled = useCapabilitiesStore((s) => s.bgRemoverServiceEnabled);
  const bgRemoverStatus = useCapabilitiesStore((s) => s.bgRemoverStatus);
  const bgRemoverBrowserFallback = useCapabilitiesStore((s) => s.bgRemoverBrowserFallback);

  // Layer 1: Original working image
  const workSource = useMemo(() => {
    if (!sourceImage) return null;
    return createCanvasFromImage(sourceImage, MAX_WORK_DIM);
  }, [sourceImage]);

  // Layer 2: Raw AI mask (grayscale Uint8ClampedArray)
  const [rawMask, setRawMask] = useState<Uint8ClampedArray | null>(null);
  const [maskMeta, setMaskMeta] = useState<MaskMetadata | null>(null);

  // Layer 3: Manual retouch layer (stored in ref for 60 FPS strokes + version counter)
  const manualLayerRef = useRef<Uint8ClampedArray | null>(null);
  const undoStackRef = useRef<ManualLayerPatch[]>([]);
  const redoStackRef = useRef<ManualLayerPatch[]>([]);
  const [manualVersion, setManualVersion] = useState(0);
  const [undoCount, setUndoCount] = useState(0);
  const [redoCount, setRedoCount] = useState(0);

  // Active control section
  const [activeSection, setActiveSection] = useState<ControlSection>('ai');
  const [alphaMattingOpen, setAlphaMattingOpen] = useState(false);

  // Parameters
  const [aiOptions, setAiOptions] = useState<AiExtractionOptions>(() => ({
    ...DEFAULT_AI_OPTIONS,
    profile: defaultProfile || 'balanced',
  }));
  const [refinement, setRefinement] = useState<MaskRefinementSettings>(DEFAULT_REFINEMENT);
  const [brush, setBrush] = useState<BrushSettings>(DEFAULT_BRUSH);
  const [background, setBackground] = useState<BackgroundSettings>(DEFAULT_BACKGROUND);
  const [bgImageEl, setBgImageEl] = useState<HTMLImageElement | null>(null);
  const [bgImageLabel, setBgImageLabel] = useState<string | null>(null);
  const [bgPickerOpen, setBgPickerOpen] = useState(false);
  const [shadow, setShadow] = useState<ShadowSettings>(DEFAULT_SHADOW);
  const [sticker, setSticker] = useState<StickerSettings>(DEFAULT_STICKER);
  const [framing, setFraming] = useState<FramingSettings>(DEFAULT_FRAMING);
  const [inspectionView, setInspectionView] = useState<InspectionViewMode>('transparent');

  // Extraction state
  const [extracting, setExtracting] = useState(false);
  const [extractProgress, setExtractProgress] = useState(0);
  const [extractLabel, setExtractLabel] = useState('');
  const [extractError, setExtractError] = useState<string | null>(null);
  const [usingFallbackNotice, setUsingFallbackNotice] = useState(false);
  const extractAbortRef = useRef<AbortController | null>(null);
  const autoExtractedNodeRef = useRef<string | null>(null);

  // Viewport: zoom, pan, Before/After slider, cursor
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const displayCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const localBgFileRef = useRef<HTMLInputElement | null>(null);

  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [spaceHeld, setSpaceHeld] = useState(false);
  const [compareActive, setCompareActive] = useState(false);
  const [compareSplit, setCompareSplit] = useState(50); // 0..100 %
  const [holdOriginal, setHoldOriginal] = useState(false);
  const [cursorPos, setCursorPos] = useState<{ x: number; y: number; inside: boolean }>({
    x: 0,
    y: 0,
    inside: false,
  });
  const [composedSize, setComposedSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });

  // Active pointer interaction refs
  const panDragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(
    null
  );
  const splitDragRef = useRef(false);
  const brushStrokeRef = useRef<{
    active: boolean;
    lastX: number;
    lastY: number;
    dirty: { x: number; y: number; w: number; h: number } | null;
    beforeFull: Uint8ClampedArray | null;
  } | null>(null);

  // Sync default profile once capabilities finish loading if user hasn't extracted yet
  useEffect(() => {
    if (!rawMask && defaultProfile) {
      setAiOptions((prev) => ({ ...prev, profile: defaultProfile }));
    }
  }, [defaultProfile, rawMask]);

  // Reset manual layer whenever workSource dimensions change
  useEffect(() => {
    if (!workSource) {
      manualLayerRef.current = null;
      undoStackRef.current = [];
      redoStackRef.current = [];
      setUndoCount(0);
      setRedoCount(0);
      return;
    }
    manualLayerRef.current = createManualLayer(workSource.width, workSource.height);
    undoStackRef.current = [];
    redoStackRef.current = [];
    setUndoCount(0);
    setRedoCount(0);
    setManualVersion((v) => v + 1);
  }, [workSource]);

  // Abort any in-flight extraction on unmount
  useEffect(() => {
    return () => {
      extractAbortRef.current?.abort();
    };
  }, []);

  const pushUndoPatch = useCallback((patch: ManualLayerPatch) => {
    undoStackRef.current.push(patch);
    if (undoStackRef.current.length > MAX_UNDO_STEPS) {
      undoStackRef.current.shift();
    }
    redoStackRef.current = [];
    setUndoCount(undoStackRef.current.length);
    setRedoCount(0);
  }, []);

  const handleUndo = useCallback(() => {
    if (!workSource || !manualLayerRef.current || undoStackRef.current.length === 0) return;
    const patch = undoStackRef.current.pop()!;
    applyManualPatch(manualLayerRef.current, workSource.width, patch, 'undo');
    redoStackRef.current.push(patch);
    setUndoCount(undoStackRef.current.length);
    setRedoCount(redoStackRef.current.length);
    setManualVersion((v) => v + 1);
  }, [workSource]);

  const handleRedo = useCallback(() => {
    if (!workSource || !manualLayerRef.current || redoStackRef.current.length === 0) return;
    const patch = redoStackRef.current.pop()!;
    applyManualPatch(manualLayerRef.current, workSource.width, patch, 'redo');
    undoStackRef.current.push(patch);
    setUndoCount(undoStackRef.current.length);
    setRedoCount(redoStackRef.current.length);
    setManualVersion((v) => v + 1);
  }, [workSource]);

  const handleResetManualLayer = useCallback(() => {
    if (!workSource) return;
    manualLayerRef.current = createManualLayer(workSource.width, workSource.height);
    undoStackRef.current = [];
    redoStackRef.current = [];
    setUndoCount(0);
    setRedoCount(0);
    setManualVersion((v) => v + 1);
    onToast?.('Retoques manuales restablecidos a la máscara IA', 'info');
  }, [workSource, onToast]);

  // Keyboard shortcuts: Ctrl+Z, Ctrl+Y / Ctrl+Shift+Z, Space pan
  useEffect(() => {
    const isEditableTarget = (el: EventTarget | null) => {
      if (!(el instanceof HTMLElement)) return false;
      const tag = el.tagName.toLowerCase();
      return tag === 'input' || tag === 'textarea' || tag === 'select' || el.isContentEditable;
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (isEditableTarget(e.target)) return;
      if (e.code === 'Space') {
        e.preventDefault();
        setSpaceHeld(true);
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) handleRedo();
        else handleUndo();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        handleRedo();
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') {
        setSpaceHeld(false);
        panDragRef.current = null;
      }
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [handleUndo, handleRedo]);

  // Fit canvas to viewport
  const handleFitZoom = useCallback(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, []);

  // Run local browser fallback segmentation
  const runLocalFallback = useCallback(
    async (profile: BgRemoverProfile, signal: AbortSignal) => {
      if (!workSource) return;
      setUsingFallbackNotice(true);
      setExtractLabel('Iniciando segmentación local en tu navegador...');
      setExtractProgress(5);
      const localRes = await runLocalBrowserBgRemoval(
        workSource.rgba,
        workSource.width,
        workSource.height,
        profile,
        (pct, label) => {
          setExtractProgress(pct);
          setExtractLabel(label);
        },
        signal
      );
      setRawMask(localRes.mask);
      setMaskMeta({
        width: localRes.width,
        height: localRes.height,
        modelUsed: localRes.modelUsed,
        inferenceMs: localRes.inferenceMs,
        cached: false,
        source: 'browser',
      });
      onToast?.('Fondo eliminado en modo local (navegador)', 'info');
    },
    [workSource, onToast]
  );

  // Run AI extraction (server first, automatic fallback if 503 + browser_fallback allowed)
  const handleExtractMask = useCallback(
    async (opts?: { forceRefresh?: boolean; forceLocal?: boolean }) => {
      if (!workSource) return;
      extractAbortRef.current?.abort();
      const controller = new AbortController();
      extractAbortRef.current = controller;

      setExtracting(true);
      setExtractError(null);
      setUsingFallbackNotice(false);
      setExtractProgress(opts?.forceLocal ? 5 : 20);
      setExtractLabel(
        opts?.forceLocal
          ? 'Preparando segmentación local...'
          : bgRemoverStatus === 'sleeping'
            ? 'Despertando motor IA y extrayendo sujeto...'
            : 'Extrayendo sujeto con IA...'
      );

      try {
        if (opts?.forceLocal || (!bgRemoverServiceEnabled && bgRemoverBrowserFallback)) {
          await runLocalFallback(aiOptions.profile, controller.signal);
          return;
        }

        const result = await api.fetchRemoveBgMask(
          node.id,
          {
            profile: aiOptions.profile,
            alpha_matting: aiOptions.alphaMatting,
            fg_threshold: aiOptions.fgThreshold,
            bg_threshold: aiOptions.bgThreshold,
            erode_size: aiOptions.erodeSize,
            force_refresh: Boolean(opts?.forceRefresh),
          },
          controller.signal
        );

        setExtractProgress(85);
        setExtractLabel('Procesando máscara de alta precisión...');
        const maskImg = await decodeBlobToImage(result.blob);
        const maskData = extractMaskGrayscaleFromImage(
          maskImg,
          workSource.width,
          workSource.height
        );

        setRawMask(maskData);
        setMaskMeta({
          width: result.width || workSource.width,
          height: result.height || workSource.height,
          modelUsed: result.modelUsed,
          inferenceMs: result.inferenceMs,
          cached: result.cached,
          source: 'server',
        });
        setExtractProgress(100);
        setExtractLabel('Máscara lista');
        onToast?.(
          result.cached
            ? 'Máscara IA cargada desde caché'
            : `Fondo eliminado con IA (${Math.round(result.inferenceMs)} ms)`,
          'success'
        );
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        const isUnavailable =
          err instanceof ApiError &&
          (err.status === 503 || err.code === 'BG_REMOVER_UNAVAILABLE');
        const serverAllowsFallback = extractFallbackFlag(err);
        const canFallback =
          serverAllowsFallback === true ||
          (serverAllowsFallback === null && bgRemoverBrowserFallback);

        if (isUnavailable && canFallback) {
          try {
            await runLocalFallback(aiOptions.profile, controller.signal);
            return;
          } catch (fbErr) {
            if (fbErr instanceof DOMException && fbErr.name === 'AbortError') return;
            setExtractError(
              fbErr instanceof Error ? fbErr.message : 'Error en segmentación local'
            );
            return;
          }
        }

        const msg =
          err instanceof Error
            ? err.message
            : 'No se pudo extraer la máscara del fondo.';
        setExtractError(msg);
        onToast?.(msg, 'error');
      } finally {
        if (extractAbortRef.current === controller) {
          setExtracting(false);
        }
      }
    },
    [
      workSource,
      node.id,
      aiOptions,
      bgRemoverServiceEnabled,
      bgRemoverStatus,
      bgRemoverBrowserFallback,
      runLocalFallback,
      onToast,
    ]
  );

  // Trigger auto-extract once when opened from contextual "Quitar fondo" action
  useEffect(() => {
    if (!autoExtract || !workSource || rawMask || extracting) return;
    if (autoExtractedNodeRef.current === node.id) return;
    autoExtractedNodeRef.current = node.id;
    void handleExtractMask();
  }, [autoExtract, workSource, rawMask, extracting, node.id, handleExtractMask]);

  // Memoize refined alpha mask (recomputes instantly without re-calling AI)
  const refinedAlpha = useMemo(() => {
    if (!rawMask || !workSource) return null;
    // manualVersion forces recompute after in-place brush/wand edits
    void manualVersion;
    return computeRefinedMask(
      rawMask,
      manualLayerRef.current,
      workSource.width,
      workSource.height,
      refinement
    );
  }, [rawMask, workSource, refinement, manualVersion]);

  // Real-time 60 FPS canvas composition via requestAnimationFrame
  useEffect(() => {
    const canvas = displayCanvasRef.current;
    if (!canvas || !workSource) return;

    const rafId = window.requestAnimationFrame(() => {
      if (!refinedAlpha || holdOriginal) {
        canvas.width = workSource.width;
        canvas.height = workSource.height;
        const ctx = canvas.getContext('2d');
        ctx?.drawImage(workSource.canvas, 0, 0);
        setComposedSize({ w: workSource.width, h: workSource.height });
        return;
      }

      const composed = composeToCanvas({
        width: workSource.width,
        height: workSource.height,
        sourceCanvas: workSource.canvas,
        sourceRgba: workSource.rgba,
        refinedAlpha,
        refinement,
        background,
        backgroundImage: bgImageEl,
        shadow,
        sticker,
        framing,
        inspectionView,
        forExport: false,
      });

      canvas.width = composed.width;
      canvas.height = composed.height;
      const ctx = canvas.getContext('2d');
      ctx?.clearRect(0, 0, canvas.width, canvas.height);
      ctx?.drawImage(composed, 0, 0);
      setComposedSize({ w: composed.width, h: composed.height });
    });

    return () => window.cancelAnimationFrame(rafId);
  }, [
    workSource,
    refinedAlpha,
    holdOriginal,
    refinement,
    background,
    bgImageEl,
    shadow,
    sticker,
    framing,
    inspectionView,
  ]);

  // Expose full-resolution export builder to ImageStudioModal
  const hasTransparency = background.mode === 'transparent';
  const fallbackFillColor = background.mode === 'solid' ? background.solidColor : '#FFFFFF';

  const renderFullCanvas = useCallback((): HTMLCanvasElement | null => {
    if (!sourceImage || !workSource || !refinedAlpha) return null;
    const natW = sourceImage.naturalWidth || workSource.width;
    const natH = sourceImage.naturalHeight || workSource.height;

    // If working resolution equals natural resolution, export directly
    if (natW === workSource.width && natH === workSource.height) {
      return composeToCanvas({
        width: workSource.width,
        height: workSource.height,
        sourceCanvas: workSource.canvas,
        sourceRgba: workSource.rgba,
        refinedAlpha,
        refinement,
        background,
        backgroundImage: bgImageEl,
        shadow,
        sticker,
        framing,
        forExport: true,
      });
    }

    // Upsample refined mask onto full-resolution source for lossless export
    const fullSrc = createCanvasFromImage(sourceImage, Math.max(natW, natH));
    const fullAlpha = upsampleMaskToSize(
      refinedAlpha,
      workSource.width,
      workSource.height,
      fullSrc.width,
      fullSrc.height
    );
    return composeToCanvas({
      width: fullSrc.width,
      height: fullSrc.height,
      sourceCanvas: fullSrc.canvas,
      sourceRgba: fullSrc.rgba,
      refinedAlpha: fullAlpha,
      refinement,
      background,
      backgroundImage: bgImageEl,
      shadow,
      sticker,
      framing,
      forExport: true,
    });
  }, [
    sourceImage,
    workSource,
    refinedAlpha,
    refinement,
    background,
    bgImageEl,
    shadow,
    sticker,
    framing,
  ]);

  useEffect(() => {
    onExportChange?.({
      isActive: Boolean(rawMask && refinedAlpha),
      hasTransparency,
      fallbackFillColor,
      renderFullCanvas,
    });
  }, [rawMask, refinedAlpha, hasTransparency, fallbackFillColor, renderFullCanvas, onExportChange]);

  useEffect(() => {
    onDirtyChange?.(Boolean(rawMask));
  }, [rawMask, onDirtyChange]);

  // Helper: map client pointer position to working image pixel coordinates
  const clientToImageCoords = useCallback(
    (clientX: number, clientY: number): { x: number; y: number } | null => {
      const canvas = displayCanvasRef.current;
      if (!canvas || !workSource) return null;
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      const relX = (clientX - rect.left) / rect.width;
      const relY = (clientY - rect.top) / rect.height;
      // When autoCrop/aspect is off, display canvas matches workSource directly
      const x = relX * canvas.width;
      const y = relY * canvas.height;
      if (x < 0 || y < 0 || x >= workSource.width || y >= workSource.height) {
        return {
          x: Math.max(0, Math.min(workSource.width - 1, x)),
          y: Math.max(0, Math.min(workSource.height - 1, y)),
        };
      }
      return { x, y };
    },
    [workSource]
  );

  // Brush cursor visual size in CSS px
  const brushCursorCssSize = useMemo(() => {
    const canvas = displayCanvasRef.current;
    if (!canvas || !workSource) return brush.size * zoom;
    const rect = canvas.getBoundingClientRect();
    const scale = rect.width > 0 ? rect.width / Math.max(1, workSource.width) : zoom;
    return Math.max(6, brush.size * scale);
  }, [brush.size, zoom, workSource, composedSize]);

  // Pointer handlers on canvas viewport
  const isPanMode = brush.tool === 'pan' || spaceHeld || !rawMask || holdOriginal;
  const framingOffsetActive = framing.autoCrop || framing.aspectPreset !== 'original';

  const handleViewportPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.button !== 1) return;
    if (splitDragRef.current) return;

    if (e.button === 1 || isPanMode) {
      e.currentTarget.setPointerCapture(e.pointerId);
      panDragRef.current = {
        startX: e.clientX,
        startY: e.clientY,
        origX: pan.x,
        origY: pan.y,
      };
      return;
    }

    if (!workSource || !manualLayerRef.current) return;
    if (framingOffsetActive) {
      onToast?.('Desactiva Auto-recorte y usa aspecto Original mientras retocas con pincel', 'info');
      return;
    }

    const pt = clientToImageCoords(e.clientX, e.clientY);
    if (!pt) return;

    if (brush.tool === 'wand') {
      const { patch, erasedCount } = applyMagicWand(
        workSource.rgba,
        manualLayerRef.current,
        workSource.width,
        workSource.height,
        pt.x,
        pt.y,
        brush.wandTolerance
      );
      if (patch && erasedCount > 0) {
        pushUndoPatch(patch);
        setManualVersion((v) => v + 1);
      }
      return;
    }

    if (brush.tool === 'restore' || brush.tool === 'erase') {
      e.currentTarget.setPointerCapture(e.pointerId);
      const beforeFull = new Uint8ClampedArray(manualLayerRef.current);
      const affected = applyBrushStroke(
        manualLayerRef.current,
        workSource.width,
        workSource.height,
        pt.x,
        pt.y,
        pt.x,
        pt.y,
        brush
      );
      brushStrokeRef.current = {
        active: true,
        lastX: pt.x,
        lastY: pt.y,
        dirty: affected,
        beforeFull,
      };
      setManualVersion((v) => v + 1);
    }
  };

  const handleViewportPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const vpRect = viewportRef.current?.getBoundingClientRect();
    if (vpRect) {
      setCursorPos({
        x: e.clientX - vpRect.left,
        y: e.clientY - vpRect.top,
        inside: true,
      });
    }

    if (splitDragRef.current && vpRect) {
      const canvasRect = displayCanvasRef.current?.getBoundingClientRect();
      if (canvasRect && canvasRect.width > 0) {
        const pct = ((e.clientX - canvasRect.left) / canvasRect.width) * 100;
        setCompareSplit(Math.max(0, Math.min(100, pct)));
      }
      return;
    }

    if (panDragRef.current) {
      const dx = e.clientX - panDragRef.current.startX;
      const dy = e.clientY - panDragRef.current.startY;
      setPan({ x: panDragRef.current.origX + dx, y: panDragRef.current.origY + dy });
      return;
    }

    const stroke = brushStrokeRef.current;
    if (stroke?.active && workSource && manualLayerRef.current) {
      const pt = clientToImageCoords(e.clientX, e.clientY);
      if (!pt) return;
      const box = applyBrushStroke(
        manualLayerRef.current,
        workSource.width,
        workSource.height,
        stroke.lastX,
        stroke.lastY,
        pt.x,
        pt.y,
        brush
      );
      stroke.lastX = pt.x;
      stroke.lastY = pt.y;
      if (box) {
        if (!stroke.dirty) {
          stroke.dirty = box;
        } else {
          const x0 = Math.min(stroke.dirty.x, box.x);
          const y0 = Math.min(stroke.dirty.y, box.y);
          const x1 = Math.max(stroke.dirty.x + stroke.dirty.w, box.x + box.w);
          const y1 = Math.max(stroke.dirty.y + stroke.dirty.h, box.y + box.h);
          stroke.dirty = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
        }
      }
      setManualVersion((v) => v + 1);
    }
  };

  const handleViewportPointerUp = () => {
    splitDragRef.current = false;
    panDragRef.current = null;

    const stroke = brushStrokeRef.current;
    if (stroke?.active && stroke.dirty && stroke.beforeFull && manualLayerRef.current && workSource) {
      const { x, y, w, h } = stroke.dirty;
      const before = snapshotManualPatch(stroke.beforeFull, workSource.width, x, y, w, h);
      const after = snapshotManualPatch(manualLayerRef.current, workSource.width, x, y, w, h);
      pushUndoPatch({ x, y, w, h, before, after });
    }
    brushStrokeRef.current = null;
  };

  const handleWheelZoom = (e: React.WheelEvent<HTMLDivElement>) => {
    if (!e.ctrlKey && !e.metaKey && Math.abs(e.deltaY) < 1) return;
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.12 : 0.89;
    setZoom((z) => Math.max(0.25, Math.min(4, +(z * factor).toFixed(2))));
  };

  // Load background image from Cloud Node Picker
  const handleSelectCloudBg = async (bgNode: DriveNode) => {
    try {
      const { blob } = await fetchAuthenticatedBlob(api.getNodeDownloadUrl(bgNode.id, true));
      const img = await decodeBlobToImage(blob);
      setBgImageEl(img);
      setBgImageLabel(bgNode.name);
      setBackground((p) => ({ ...p, mode: 'image' }));
      onToast?.(`Imagen de fondo "${bgNode.name}" aplicada`, 'success');
    } catch (err) {
      onToast?.(
        err instanceof Error ? err.message : 'No se pudo cargar la imagen de fondo',
        'error'
      );
    }
  };

  // Load background image from local file input
  const handleLocalBgFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const img = await decodeBlobToImage(file);
      setBgImageEl(img);
      setBgImageLabel(file.name);
      setBackground((p) => ({ ...p, mode: 'image' }));
    } catch {
      onToast?.('Archivo de imagen inválido', 'error');
    }
  };

  const showBrushCursor =
    cursorPos.inside &&
    Boolean(rawMask) &&
    !holdOriginal &&
    !isPanMode &&
    !framingOffsetActive &&
    (brush.tool === 'restore' || brush.tool === 'erase');

  const compareOriginalUrl = useMemo(() => {
    if (!workSource) return '';
    return workSource.canvas.toDataURL('image/jpeg', 0.85);
  }, [workSource]);

  const serviceStatusHint = (() => {
    if (usingFallbackNotice) return 'Modo local activo (navegador)';
    if (!bgRemoverServiceEnabled && bgRemoverBrowserFallback) {
      return 'Microservicio IA apagado · Fallback local listo';
    }
    if (!bgRemoverEnabled && !bgRemoverBrowserFallback) {
      return 'Servicio IA no disponible';
    }
    if (bgRemoverStatus === 'sleeping') return 'Motor IA en reposo (despertará al extraer)';
    if (bgRemoverStatus === 'loading') return 'Cargando modelo IA...';
    if (bgRemoverStatus === 'ready') return 'Motor IA listo';
    return 'Motor IA';
  })();

  return (
    <>
      <input
        ref={localBgFileRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => void handleLocalBgFile(e)}
      />

      {/* Main Canvas Viewport */}
      <div className="flex-1 min-h-[44dvh] md:min-h-0 flex flex-col bg-neutral-950/90 overflow-hidden relative">
        {/* Top Canvas Toolbar */}
        <div className="min-h-10 px-2.5 py-1.5 bg-card/95 border-b flex flex-wrap items-center justify-between gap-2 text-[11px] shrink-0 z-10">
          {/* Quick Inspection View Selector */}
          <div className="flex items-center gap-1 flex-wrap" role="group" aria-label="Vista de inspección">
            {INSPECTION_VIEW_OPTIONS.map((v) => (
              <button
                key={v.id}
                type="button"
                onClick={() => setInspectionView(v.id)}
                title={v.label}
                aria-pressed={inspectionView === v.id}
                className={`px-2 py-1 rounded-lg border font-medium transition-colors whitespace-nowrap ${
                  inspectionView === v.id
                    ? 'bg-primary text-primary-foreground border-primary'
                    : 'bg-background hover:bg-accent text-muted-foreground hover:text-foreground'
                }`}
              >
                {v.shortLabel}
              </button>
            ))}
          </div>

          {/* Compare & Zoom Controls */}
          <div className="flex items-center gap-1.5 flex-wrap">
            <button
              type="button"
              disabled={!rawMask}
              onClick={() => setCompareActive((v) => !v)}
              aria-pressed={compareActive}
              title="Comparador Antes / Después con barra vertical"
              className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg border font-medium transition-colors disabled:opacity-40 whitespace-nowrap ${
                compareActive
                  ? 'bg-primary text-primary-foreground border-primary'
                  : 'bg-background hover:bg-accent'
              }`}
            >
              <SplitSquareVertical className="w-3.5 h-3.5" />
              Comparar
            </button>

            <button
              type="button"
              disabled={!rawMask}
              onPointerDown={() => setHoldOriginal(true)}
              onPointerUp={() => setHoldOriginal(false)}
              onPointerLeave={() => setHoldOriginal(false)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') setHoldOriginal(true);
              }}
              onKeyUp={() => setHoldOriginal(false)}
              title="Mantén pulsado para ver el original"
              className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border bg-background hover:bg-accent font-medium disabled:opacity-40 whitespace-nowrap"
            >
              <Eye className="w-3.5 h-3.5" />
              Ver original
            </button>

            <div className="inline-flex items-center rounded-lg border bg-background overflow-hidden">
              <button
                type="button"
                aria-label="Alejar zoom"
                onClick={() => setZoom((z) => Math.max(0.25, +(z - 0.25).toFixed(2)))}
                className="px-1.5 py-1 hover:bg-accent"
              >
                <ZoomOut className="w-3.5 h-3.5" />
              </button>
              <span className="px-1.5 tabular-nums font-medium min-w-[42px] text-center">
                {Math.round(zoom * 100)}%
              </span>
              <button
                type="button"
                aria-label="Acercar zoom"
                onClick={() => setZoom((z) => Math.min(4, +(z + 0.25).toFixed(2)))}
                className="px-1.5 py-1 hover:bg-accent"
              >
                <ZoomIn className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={handleFitZoom}
                title="Ajustar al lienzo"
                className="px-2 py-1 border-l hover:bg-accent inline-flex items-center gap-1 font-medium"
              >
                <Maximize2 className="w-3 h-3" />
                Ajustar
              </button>
            </div>
          </div>
        </div>

        {/* Interactive Canvas Area */}
        <div
          ref={viewportRef}
          onPointerDown={handleViewportPointerDown}
          onPointerMove={handleViewportPointerMove}
          onPointerUp={handleViewportPointerUp}
          onPointerCancel={handleViewportPointerUp}
          onPointerLeave={() => setCursorPos((p) => ({ ...p, inside: false }))}
          onWheel={handleWheelZoom}
          className={`flex-1 min-h-0 relative flex items-center justify-center p-4 overflow-hidden select-none touch-none ${
            showBrushCursor ? 'cursor-none' : isPanMode ? 'cursor-grab active:cursor-grabbing' : 'cursor-crosshair'
          }`}
        >
          {/* Floating progress overlay during AI/local extraction */}
          {extracting && (
            <div
              className="absolute inset-x-4 top-4 z-30 mx-auto max-w-sm rounded-xl border bg-card/95 backdrop-blur px-4 py-3 shadow-xl space-y-2 text-xs"
              data-testid="bg-extract-progress"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-2 font-medium truncate">
                  <Loader2 className="w-4 h-4 animate-spin text-primary shrink-0" />
                  {extractLabel || 'Procesando...'}
                </span>
                <span className="tabular-nums font-semibold text-primary">
                  {Math.round(extractProgress)}%
                </span>
              </div>
              <div className="h-1.5 rounded-full bg-muted overflow-hidden">
                <div
                  className="h-full bg-primary transition-all duration-150"
                  style={{ width: `${Math.max(5, Math.min(100, extractProgress))}%` }}
                />
              </div>
            </div>
          )}

          {/* Transformed Canvas Container */}
          <div
            style={{
              transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
              transformOrigin: 'center center',
            }}
            className="relative inline-block max-w-full max-h-full transition-transform duration-75"
          >
            <div
              style={
                inspectionView === 'transparent' &&
                background.mode === 'transparent' &&
                !holdOriginal
                  ? CHECKER_STYLE
                  : undefined
              }
              className="relative rounded shadow-2xl overflow-hidden"
            >
              <canvas
                ref={displayCanvasRef}
                data-testid="bg-studio-canvas"
                className="block max-h-[38dvh] md:max-h-[calc(100vh-11rem)] max-w-full object-contain"
              />

              {/* Before / After draggable vertical split comparator */}
              {compareActive && rawMask && !holdOriginal && compareOriginalUrl && (
                <>
                  <div
                    className="absolute inset-0 pointer-events-none overflow-hidden"
                    style={{ clipPath: `inset(0 ${100 - compareSplit}% 0 0)` }}
                  >
                    <img
                      src={compareOriginalUrl}
                      alt="Imagen original"
                      className="w-full h-full object-cover"
                      draggable={false}
                    />
                    <span className="absolute top-2 left-2 px-1.5 py-0.5 rounded bg-black/70 text-white text-[10px] font-semibold">
                      Antes
                    </span>
                  </div>
                  <span className="absolute top-2 right-2 px-1.5 py-0.5 rounded bg-primary/90 text-primary-foreground text-[10px] font-semibold pointer-events-none">
                    Después
                  </span>
                  <div
                    role="slider"
                    aria-label="Comparador antes y después"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={Math.round(compareSplit)}
                    tabIndex={0}
                    onPointerDown={(e) => {
                      e.stopPropagation();
                      splitDragRef.current = true;
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'ArrowLeft') setCompareSplit((v) => Math.max(0, v - 5));
                      if (e.key === 'ArrowRight') setCompareSplit((v) => Math.min(100, v + 5));
                    }}
                    style={{ left: `${compareSplit}%` }}
                    className="absolute inset-y-0 w-0.5 bg-white shadow-[0_0_8px_rgba(0,0,0,0.8)] cursor-ew-resize z-20"
                  >
                    <div className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-7 h-7 rounded-full bg-white text-neutral-900 border shadow-lg flex items-center justify-center">
                      <SplitSquareVertical className="w-3.5 h-3.5" />
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>

          {/* Empty / CTA Banner when no mask yet */}
          {!rawMask && !extracting && workSource && (
            <div className="absolute bottom-4 left-1/2 -translate-x-1/2 z-20 rounded-xl border bg-card/95 backdrop-blur px-4 py-2.5 shadow-xl flex flex-wrap items-center gap-2.5 text-xs max-w-[calc(100%-2rem)]">
              <Sparkles className="w-4 h-4 text-primary shrink-0" />
              <span className="font-medium">
                {serviceStatusHint}
              </span>
              <button
                type="button"
                onClick={() => void handleExtractMask()}
                className="px-3 py-1 rounded-lg bg-primary text-primary-foreground font-semibold hover:opacity-95"
              >
                Quitar fondo ahora
              </button>
            </div>
          )}

          {/* Real Circular Brush Cursor */}
          {showBrushCursor && (
            <div
              aria-hidden="true"
              className={`pointer-events-none absolute z-30 rounded-full border-2 -translate-x-1/2 -translate-y-1/2 shadow-[0_0_0_1px_rgba(0,0,0,0.65)] ${
                brush.tool === 'restore' ? 'border-emerald-400 bg-emerald-400/15' : 'border-rose-400 bg-rose-400/15'
              }`}
              style={{
                left: cursorPos.x,
                top: cursorPos.y,
                width: brushCursorCssSize,
                height: brushCursorCssSize,
              }}
            />
          )}
        </div>
      </div>

      {/* Right Sidebar Controls */}
      <aside className="w-full md:w-[348px] border-t md:border-t-0 md:border-l bg-card flex flex-col max-h-[46dvh] md:max-h-full shrink-0">
        {tabBar}

        {/* Sub-section Navigation */}
        <div className="grid grid-cols-4 border-b bg-muted/20 text-[11px] font-medium shrink-0">
          {(
            [
              { id: 'ai', label: 'IA', icon: Sparkles },
              { id: 'brush', label: 'Pincel', icon: Brush },
              { id: 'background', label: 'Fondo', icon: Layers },
              { id: 'finish', label: 'Acabado', icon: Frame },
            ] as const
          ).map((sec) => {
            const Icon = sec.icon;
            const active = activeSection === sec.id;
            return (
              <button
                key={sec.id}
                type="button"
                onClick={() => setActiveSection(sec.id)}
                className={`py-2 flex flex-col items-center gap-0.5 border-b-2 transition-colors ${
                  active
                    ? 'border-primary text-primary bg-background/80'
                    : 'border-transparent text-muted-foreground hover:text-foreground'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                <span>{sec.label}</span>
              </button>
            );
          })}
        </div>

        {/* Scrollable Controls Body */}
        <div className="flex-1 overflow-y-auto p-3.5 pb-16 space-y-4 text-xs">
          {/* Status / Fallback Banner */}
          {usingFallbackNotice && (
            <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-2.5 flex items-start gap-2 text-[11px] text-amber-800 dark:text-amber-200">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              <span>
                Usando segmentación local en tu navegador (microservicio IA no disponible).
                Puedes refinar el resultado con el pincel y la varita mágica.
              </span>
            </div>
          )}

          {extractError && (
            <div className="rounded-xl border border-destructive/40 bg-destructive/10 p-2.5 space-y-2 text-[11px] text-destructive">
              <p className="font-medium">{extractError}</p>
              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  onClick={() => void handleExtractMask({ forceRefresh: true })}
                  className="px-2.5 py-1 rounded-lg bg-background text-foreground border font-medium hover:bg-accent"
                >
                  Reintentar
                </button>
                <button
                  type="button"
                  onClick={() => void handleExtractMask({ forceLocal: true })}
                  className="px-2.5 py-1 rounded-lg bg-primary text-primary-foreground font-medium"
                >
                  Usar modo local
                </button>
              </div>
            </div>
          )}

          {/* SECTION 1: IA / MÁSCARA */}
          {activeSection === 'ai' && (
            <div className="space-y-3.5">
              <div className="space-y-1.5">
                <label className="font-semibold text-[11px] uppercase tracking-wider text-muted-foreground">
                  Perfil de IA
                </label>
                <div className="grid grid-cols-2 gap-1.5">
                  {BG_PROFILE_OPTIONS.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => setAiOptions((prev) => ({ ...prev, profile: p.id }))}
                      title={p.description}
                      className={`p-2 rounded-xl border text-left transition-colors ${
                        aiOptions.profile === p.id
                          ? 'bg-primary/15 border-primary text-primary'
                          : 'hover:bg-accent'
                      }`}
                    >
                      <p className="font-semibold text-[11px] leading-tight">{p.shortLabel}</p>
                    </button>
                  ))}
                </div>
                <p className="text-[11px] text-muted-foreground leading-snug">
                  {BG_PROFILE_OPTIONS.find((p) => p.id === aiOptions.profile)?.description}
                </p>
              </div>

              {/* Extract Actions */}
              <div className="space-y-2">
                <button
                  type="button"
                  disabled={extracting || !workSource}
                  onClick={() => void handleExtractMask({ forceRefresh: Boolean(rawMask) })}
                  className="w-full py-2 rounded-xl bg-primary text-primary-foreground font-semibold flex items-center justify-center gap-1.5 disabled:opacity-50"
                >
                  {extracting ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Sparkles className="w-3.5 h-3.5" />
                  )}
                  {rawMask ? 'Re-extraer máscara IA' : 'Extraer fondo con IA'}
                </button>

                {!rawMask && (
                  <button
                    type="button"
                    disabled={extracting || !workSource}
                    onClick={() => void handleExtractMask({ forceLocal: true })}
                    className="w-full py-1.5 rounded-xl border font-medium hover:bg-accent text-[11px] disabled:opacity-50"
                  >
                    Ejecutar en modo local (navegador)
                  </button>
                )}

                {maskMeta && (
                  <p className="text-[10px] text-muted-foreground text-center">
                    {maskMeta.source === 'browser' ? 'Local' : maskMeta.modelUsed} ·{' '}
                    {Math.round(maskMeta.inferenceMs)} ms
                    {maskMeta.cached ? ' · caché' : ''}
                  </p>
                )}
              </div>

              {/* Alpha Matting toggle + collapsible fine controls */}
              <div className="rounded-xl border bg-muted/20 overflow-hidden">
                <div className="flex items-center justify-between gap-2 px-3 py-2.5">
                  <button
                    type="button"
                    onClick={() => setAlphaMattingOpen((o) => !o)}
                    className="flex items-center gap-1.5 font-medium text-left flex-1"
                  >
                    {alphaMattingOpen ? (
                      <ChevronDown className="w-3.5 h-3.5" />
                    ) : (
                      <ChevronRight className="w-3.5 h-3.5" />
                    )}
                    <span>Alpha Matting (cabello / borde fino)</span>
                  </button>
                  <ToggleSwitch
                    size="sm"
                    checked={aiOptions.alphaMatting}
                    onCheckedChange={(v) => setAiOptions((p) => ({ ...p, alphaMatting: v }))}
                    aria-label="Activar Alpha Matting"
                  />
                </div>
                {alphaMattingOpen && (
                  <div className="px-3 pb-3 pt-1 border-t space-y-2.5 text-[11px]">
                    <div className="space-y-0.5">
                      <div className="flex justify-between">
                        <span>Umbral sujeto</span>
                        <span className="tabular-nums font-medium">{aiOptions.fgThreshold}</span>
                      </div>
                      <input
                        type="range"
                        min={1}
                        max={255}
                        value={aiOptions.fgThreshold}
                        onChange={(e) =>
                          setAiOptions((p) => ({ ...p, fgThreshold: Number(e.target.value) }))
                        }
                        className="w-full accent-primary"
                      />
                    </div>
                    <div className="space-y-0.5">
                      <div className="flex justify-between">
                        <span>Umbral fondo</span>
                        <span className="tabular-nums font-medium">{aiOptions.bgThreshold}</span>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={254}
                        value={aiOptions.bgThreshold}
                        onChange={(e) =>
                          setAiOptions((p) => ({ ...p, bgThreshold: Number(e.target.value) }))
                        }
                        className="w-full accent-primary"
                      />
                    </div>
                    <div className="space-y-0.5">
                      <div className="flex justify-between">
                        <span>Erosión</span>
                        <span className="tabular-nums font-medium">{aiOptions.erodeSize} px</span>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={40}
                        value={aiOptions.erodeSize}
                        onChange={(e) =>
                          setAiOptions((p) => ({ ...p, erodeSize: Number(e.target.value) }))
                        }
                        className="w-full accent-primary"
                      />
                    </div>
                  </div>
                )}
              </div>

              {/* Real-time Mask Refinement Sliders */}
              <div className="space-y-2.5 border-t pt-3">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-[11px] uppercase tracking-wider text-muted-foreground flex items-center gap-1">
                    <SlidersHorizontal className="w-3 h-3" /> Refinamiento en vivo
                  </span>
                  <button
                    type="button"
                    onClick={() => setRefinement(DEFAULT_REFINEMENT)}
                    className="text-[11px] text-primary hover:underline"
                  >
                    Restablecer
                  </button>
                </div>

                {(
                  [
                    {
                      key: 'defringe',
                      label: 'Descontaminación (Defringe)',
                      min: 0,
                      max: 100,
                      unit: '%',
                    },
                    {
                      key: 'edgeShift',
                      label: 'Desplazar borde',
                      min: -10,
                      max: 10,
                      unit: ' px',
                    },
                    { key: 'feather', label: 'Suavizado (Feather)', min: 0, max: 15, unit: ' px' },
                    { key: 'contrast', label: 'Contraste / Umbral', min: 0, max: 100, unit: '%' },
                  ] as const
                ).map((s) => (
                  <div key={s.key} className="space-y-0.5">
                    <div className="flex justify-between">
                      <span>{s.label}</span>
                      <span className="tabular-nums font-medium">
                        {refinement[s.key] > 0 && s.key === 'edgeShift' ? '+' : ''}
                        {refinement[s.key]}
                        {s.unit}
                      </span>
                    </div>
                    <input
                      type="range"
                      min={s.min}
                      max={s.max}
                      value={refinement[s.key]}
                      aria-label={s.label}
                      onChange={(e) =>
                        setRefinement((p) => ({ ...p, [s.key]: Number(e.target.value) }))
                      }
                      className="w-full accent-primary"
                    />
                  </div>
                ))}

                <div className="flex items-center justify-between pt-1">
                  <span className="font-medium">Invertir máscara</span>
                  <ToggleSwitch
                    size="sm"
                    checked={refinement.invert}
                    onCheckedChange={(v) => setRefinement((p) => ({ ...p, invert: v }))}
                    aria-label="Invertir máscara"
                  />
                </div>
              </div>
            </div>
          )}

          {/* SECTION 2: PINCEL / RETOQUE */}
          {activeSection === 'brush' && (
            <div className="space-y-3.5">
              <div className="space-y-1.5">
                <span className="font-semibold text-[11px] uppercase tracking-wider text-muted-foreground">
                  Herramienta de retoque
                </span>
                <div className="grid grid-cols-2 gap-1.5">
                  {(
                    [
                      { id: 'restore', label: 'Restaurar', icon: Brush },
                      { id: 'erase', label: 'Borrar', icon: Eraser },
                      { id: 'wand', label: 'Varita mágica', icon: Wand2 },
                      { id: 'pan', label: 'Mano (mover)', icon: Hand },
                    ] as Array<{ id: RetouchTool; label: string; icon: React.FC<{ className?: string }> }>
                  ).map((t) => {
                    const Icon = t.icon;
                    return (
                      <button
                        key={t.id}
                        type="button"
                        onClick={() => setBrush((p) => ({ ...p, tool: t.id }))}
                        className={`flex items-center gap-1.5 px-2.5 py-2 rounded-xl border font-medium transition-colors ${
                          brush.tool === t.id
                            ? 'bg-primary text-primary-foreground border-primary'
                            : 'hover:bg-accent'
                        }`}
                      >
                        <Icon className="w-3.5 h-3.5 shrink-0" />
                        <span className="truncate">{t.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {(brush.tool === 'restore' || brush.tool === 'erase') && (
                <div className="space-y-2.5 border-t pt-3">
                  <div className="space-y-0.5">
                    <div className="flex justify-between">
                      <span>Tamaño</span>
                      <span className="tabular-nums font-medium">{brush.size} px</span>
                    </div>
                    <input
                      type="range"
                      min={4}
                      max={180}
                      value={brush.size}
                      aria-label="Tamaño del pincel"
                      onChange={(e) => setBrush((p) => ({ ...p, size: Number(e.target.value) }))}
                      className="w-full accent-primary"
                    />
                  </div>
                  <div className="space-y-0.5">
                    <div className="flex justify-between">
                      <span>Dureza</span>
                      <span className="tabular-nums font-medium">{brush.hardness}%</span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={100}
                      value={brush.hardness}
                      aria-label="Dureza del pincel"
                      onChange={(e) =>
                        setBrush((p) => ({ ...p, hardness: Number(e.target.value) }))
                      }
                      className="w-full accent-primary"
                    />
                  </div>
                  <div className="space-y-0.5">
                    <div className="flex justify-between">
                      <span>Opacidad</span>
                      <span className="tabular-nums font-medium">{brush.opacity}%</span>
                    </div>
                    <input
                      type="range"
                      min={5}
                      max={100}
                      value={brush.opacity}
                      aria-label="Opacidad del pincel"
                      onChange={(e) => setBrush((p) => ({ ...p, opacity: Number(e.target.value) }))}
                      className="w-full accent-primary"
                    />
                  </div>
                </div>
              )}

              {brush.tool === 'wand' && (
                <div className="space-y-2 border-t pt-3">
                  <p className="text-[11px] text-muted-foreground leading-snug">
                    Haz clic en un hueco interno cerrado (como entre los brazos o el asa de una
                    taza) para borrar píxeles de color similar.
                  </p>
                  <div className="space-y-0.5">
                    <div className="flex justify-between">
                      <span>Tolerancia</span>
                      <span className="tabular-nums font-medium">{brush.wandTolerance}</span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={100}
                      value={brush.wandTolerance}
                      aria-label="Tolerancia varita mágica"
                      onChange={(e) =>
                        setBrush((p) => ({ ...p, wandTolerance: Number(e.target.value) }))
                      }
                      className="w-full accent-primary"
                    />
                  </div>
                </div>
              )}

              {/* Undo / Redo / Reset */}
              <div className="space-y-2 border-t pt-3">
                <div className="grid grid-cols-2 gap-1.5">
                  <button
                    type="button"
                    disabled={undoCount === 0}
                    onClick={handleUndo}
                    className="inline-flex items-center justify-center gap-1.5 py-2 rounded-xl border font-medium hover:bg-accent disabled:opacity-40"
                    title="Deshacer (Ctrl+Z)"
                  >
                    <Undo2 className="w-3.5 h-3.5" />
                    Deshacer ({undoCount})
                  </button>
                  <button
                    type="button"
                    disabled={redoCount === 0}
                    onClick={handleRedo}
                    className="inline-flex items-center justify-center gap-1.5 py-2 rounded-xl border font-medium hover:bg-accent disabled:opacity-40"
                    title="Rehacer (Ctrl+Y)"
                  >
                    <Redo2 className="w-3.5 h-3.5" />
                    Rehacer ({redoCount})
                  </button>
                </div>
                <button
                  type="button"
                  disabled={!rawMask}
                  onClick={handleResetManualLayer}
                  className="w-full inline-flex items-center justify-center gap-1.5 py-2 rounded-xl border font-medium hover:bg-accent disabled:opacity-40"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  Restablecer máscara IA
                </button>
                <p className="text-[10px] text-muted-foreground leading-snug">
                  Atajos: <kbd className="px-1 rounded border">Ctrl+Z</kbd> deshacer ·{' '}
                  <kbd className="px-1 rounded border">Ctrl+Y</kbd> rehacer · mantén{' '}
                  <kbd className="px-1 rounded border">Espacio</kbd> para mover.
                </p>
              </div>
            </div>
          )}

          {/* SECTION 3: FONDO */}
          {activeSection === 'background' && (
            <div className="space-y-3.5">
              <div className="space-y-1.5">
                <span className="font-semibold text-[11px] uppercase tracking-wider text-muted-foreground">
                  Tipo de fondo
                </span>
                <div className="grid grid-cols-2 gap-1.5">
                  {(
                    [
                      { id: 'transparent', label: 'Transparente' },
                      { id: 'solid', label: 'Color sólido' },
                      { id: 'gradient', label: 'Degradado' },
                      { id: 'image', label: 'Imagen de fondo' },
                      { id: 'portrait_blur', label: 'Desenfoque retrato' },
                    ] as Array<{ id: BackgroundMode; label: string }>
                  ).map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => setBackground((p) => ({ ...p, mode: m.id }))}
                      className={`py-2 px-2 rounded-xl border font-medium transition-colors ${
                        m.id === 'portrait_blur' ? 'col-span-2' : ''
                      } ${
                        background.mode === m.id
                          ? 'bg-primary text-primary-foreground border-primary'
                          : 'hover:bg-accent'
                      }`}
                    >
                      {m.label}
                    </button>
                  ))}
                </div>
              </div>

              {background.mode === 'solid' && (
                <div className="space-y-2.5 border-t pt-3">
                  <div className="flex items-center gap-2">
                    <input
                      type="color"
                      aria-label="Color de fondo"
                      value={background.solidColor}
                      onChange={(e) =>
                        setBackground((p) => ({ ...p, solidColor: e.target.value.toUpperCase() }))
                      }
                      className="w-9 h-9 rounded-lg border cursor-pointer bg-transparent p-0.5"
                    />
                    <input
                      type="text"
                      value={background.solidColor}
                      onChange={(e) => setBackground((p) => ({ ...p, solidColor: e.target.value }))}
                      placeholder="#FFFFFF"
                      className="flex-1 rounded-lg border bg-background px-2.5 py-2 font-mono text-xs"
                    />
                  </div>
                  <div className="flex items-center gap-2 flex-wrap">
                    {SOLID_COLOR_PRESETS.map((preset) => (
                      <button
                        key={preset.hex}
                        type="button"
                        title={`${preset.label} (${preset.hex})`}
                        aria-label={`Color ${preset.label}`}
                        onClick={() => setBackground((p) => ({ ...p, solidColor: preset.hex }))}
                        style={{ backgroundColor: preset.hex }}
                        className={`w-7 h-7 rounded-full border-2 transition-transform hover:scale-110 ${
                          background.solidColor.toUpperCase() === preset.hex
                            ? 'border-primary ring-2 ring-primary/30'
                            : 'border-muted-foreground/40'
                        }`}
                      />
                    ))}
                  </div>
                </div>
              )}

              {background.mode === 'gradient' && (
                <div className="space-y-2.5 border-t pt-3">
                  <div className="grid grid-cols-2 gap-2">
                    <label className="space-y-1">
                      <span className="text-[11px] text-muted-foreground">Color inicial</span>
                      <div className="flex items-center gap-1.5">
                        <input
                          type="color"
                          value={background.gradientColorA}
                          onChange={(e) =>
                            setBackground((p) => ({ ...p, gradientColorA: e.target.value }))
                          }
                          className="w-8 h-8 rounded border cursor-pointer bg-transparent"
                        />
                        <span className="font-mono text-[10px]">{background.gradientColorA}</span>
                      </div>
                    </label>
                    <label className="space-y-1">
                      <span className="text-[11px] text-muted-foreground">Color final</span>
                      <div className="flex items-center gap-1.5">
                        <input
                          type="color"
                          value={background.gradientColorB}
                          onChange={(e) =>
                            setBackground((p) => ({ ...p, gradientColorB: e.target.value }))
                          }
                          className="w-8 h-8 rounded border cursor-pointer bg-transparent"
                        />
                        <span className="font-mono text-[10px]">{background.gradientColorB}</span>
                      </div>
                    </label>
                  </div>
                  <div className="grid grid-cols-2 gap-1.5">
                    {(
                      [
                        { id: 'linear', label: 'Lineal' },
                        { id: 'radial', label: 'Radial' },
                      ] as const
                    ).map((gt) => (
                      <button
                        key={gt.id}
                        type="button"
                        onClick={() => setBackground((p) => ({ ...p, gradientType: gt.id }))}
                        className={`py-1.5 rounded-lg border font-medium ${
                          background.gradientType === gt.id
                            ? 'bg-primary text-primary-foreground border-primary'
                            : 'hover:bg-accent'
                        }`}
                      >
                        {gt.label}
                      </button>
                    ))}
                  </div>
                  {background.gradientType === 'linear' && (
                    <div className="space-y-0.5">
                      <div className="flex justify-between">
                        <span>Ángulo</span>
                        <span className="tabular-nums font-medium">{background.gradientAngle}°</span>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={360}
                        value={background.gradientAngle}
                        onChange={(e) =>
                          setBackground((p) => ({ ...p, gradientAngle: Number(e.target.value) }))
                        }
                        className="w-full accent-primary"
                      />
                    </div>
                  )}
                </div>
              )}

              {background.mode === 'image' && (
                <div className="space-y-2.5 border-t pt-3">
                  <div className="grid grid-cols-2 gap-1.5">
                    <button
                      type="button"
                      onClick={() => setBgPickerOpen(true)}
                      className="inline-flex items-center justify-center gap-1.5 py-2 rounded-xl border font-medium hover:bg-accent"
                    >
                      <FolderOpen className="w-3.5 h-3.5 text-primary" />
                      NexDrive
                    </button>
                    <button
                      type="button"
                      onClick={() => localBgFileRef.current?.click()}
                      className="inline-flex items-center justify-center gap-1.5 py-2 rounded-xl border font-medium hover:bg-accent"
                    >
                      <Upload className="w-3.5 h-3.5" />
                      Subir local
                    </button>
                  </div>
                  {bgImageLabel && (
                    <p className="text-[11px] text-muted-foreground flex items-center gap-1.5 truncate">
                      <ImageIcon className="w-3.5 h-3.5 shrink-0" />
                      <span className="truncate">{bgImageLabel}</span>
                    </p>
                  )}
                  <div className="grid grid-cols-2 gap-1.5">
                    {(
                      [
                        { id: 'cover', label: 'Cubrir' },
                        { id: 'contain', label: 'Contener' },
                      ] as const
                    ).map((fit) => (
                      <button
                        key={fit.id}
                        type="button"
                        onClick={() => setBackground((p) => ({ ...p, imageFit: fit.id }))}
                        className={`py-1.5 rounded-lg border font-medium ${
                          background.imageFit === fit.id
                            ? 'bg-primary text-primary-foreground border-primary'
                            : 'hover:bg-accent'
                        }`}
                      >
                        {fit.label}
                      </button>
                    ))}
                  </div>
                  <div className="space-y-0.5">
                    <div className="flex justify-between">
                      <span>Desenfoque fondo</span>
                      <span className="tabular-nums font-medium">{background.imageBlur} px</span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={30}
                      value={background.imageBlur}
                      onChange={(e) =>
                        setBackground((p) => ({ ...p, imageBlur: Number(e.target.value) }))
                      }
                      className="w-full accent-primary"
                    />
                  </div>
                </div>
              )}

              {background.mode === 'portrait_blur' && (
                <div className="space-y-1.5 border-t pt-3">
                  <p className="text-[11px] text-muted-foreground leading-snug">
                    Mantiene el sujeto nítido y desenfoca el fondo original (efecto Modo Retrato).
                  </p>
                  <div className="flex justify-between">
                    <span>Intensidad de desenfoque</span>
                    <span className="tabular-nums font-medium">{background.portraitBlur} px</span>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={30}
                    value={background.portraitBlur}
                    onChange={(e) =>
                      setBackground((p) => ({ ...p, portraitBlur: Number(e.target.value) }))
                    }
                    className="w-full accent-primary"
                  />
                </div>
              )}
            </div>
          )}

          {/* SECTION 4: ACABADOS Y ENCUADRE */}
          {activeSection === 'finish' && (
            <div className="space-y-4">
              {/* Shadow */}
              <div className="space-y-2.5">
                <span className="font-semibold text-[11px] uppercase tracking-wider text-muted-foreground">
                  Sombra del sujeto
                </span>
                <div className="grid grid-cols-3 gap-1.5">
                  {(
                    [
                      { id: 'none', label: 'Ninguna' },
                      { id: 'drop', label: 'Paralela' },
                      { id: 'contact', label: 'Contacto' },
                    ] as Array<{ id: ShadowType; label: string }>
                  ).map((st) => (
                    <button
                      key={st.id}
                      type="button"
                      onClick={() => setShadow((p) => ({ ...p, type: st.id }))}
                      className={`py-1.5 rounded-lg border font-medium ${
                        shadow.type === st.id
                          ? 'bg-primary text-primary-foreground border-primary'
                          : 'hover:bg-accent'
                      }`}
                    >
                      {st.label}
                    </button>
                  ))}
                </div>
                {shadow.type !== 'none' && (
                  <div className="space-y-2 pt-1">
                    <div className="space-y-0.5">
                      <div className="flex justify-between">
                        <span>Desenfoque</span>
                        <span className="tabular-nums font-medium">{shadow.blur} px</span>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={60}
                        value={shadow.blur}
                        onChange={(e) => setShadow((p) => ({ ...p, blur: Number(e.target.value) }))}
                        className="w-full accent-primary"
                      />
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <div className="space-y-0.5">
                        <div className="flex justify-between">
                          <span>Offset X</span>
                          <span className="tabular-nums font-medium">{shadow.offsetX}</span>
                        </div>
                        <input
                          type="range"
                          min={-80}
                          max={80}
                          value={shadow.offsetX}
                          onChange={(e) =>
                            setShadow((p) => ({ ...p, offsetX: Number(e.target.value) }))
                          }
                          className="w-full accent-primary"
                        />
                      </div>
                      <div className="space-y-0.5">
                        <div className="flex justify-between">
                          <span>Offset Y</span>
                          <span className="tabular-nums font-medium">{shadow.offsetY}</span>
                        </div>
                        <input
                          type="range"
                          min={-80}
                          max={80}
                          value={shadow.offsetY}
                          onChange={(e) =>
                            setShadow((p) => ({ ...p, offsetY: Number(e.target.value) }))
                          }
                          className="w-full accent-primary"
                        />
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <div className="flex-1 space-y-0.5">
                        <div className="flex justify-between">
                          <span>Opacidad</span>
                          <span className="tabular-nums font-medium">{shadow.opacity}%</span>
                        </div>
                        <input
                          type="range"
                          min={0}
                          max={100}
                          value={shadow.opacity}
                          onChange={(e) =>
                            setShadow((p) => ({ ...p, opacity: Number(e.target.value) }))
                          }
                          className="w-full accent-primary"
                        />
                      </div>
                      <input
                        type="color"
                        aria-label="Color de sombra"
                        value={shadow.color}
                        onChange={(e) => setShadow((p) => ({ ...p, color: e.target.value }))}
                        className="w-8 h-8 rounded border cursor-pointer bg-transparent mt-3"
                      />
                    </div>
                  </div>
                )}
              </div>

              {/* Sticker Outline */}
              <div className="space-y-2.5 border-t pt-3">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-[11px] uppercase tracking-wider text-muted-foreground">
                    Contorno tipo Sticker
                  </span>
                  <ToggleSwitch
                    size="sm"
                    checked={sticker.enabled}
                    onCheckedChange={(v) => setSticker((p) => ({ ...p, enabled: v }))}
                    aria-label="Activar contorno tipo sticker"
                  />
                </div>
                {sticker.enabled && (
                  <div className="flex items-center gap-2">
                    <div className="flex-1 space-y-0.5">
                      <div className="flex justify-between">
                        <span>Grosor</span>
                        <span className="tabular-nums font-medium">{sticker.thickness} px</span>
                      </div>
                      <input
                        type="range"
                        min={1}
                        max={30}
                        value={sticker.thickness}
                        onChange={(e) =>
                          setSticker((p) => ({ ...p, thickness: Number(e.target.value) }))
                        }
                        className="w-full accent-primary"
                      />
                    </div>
                    <input
                      type="color"
                      aria-label="Color de contorno sticker"
                      value={sticker.color}
                      onChange={(e) => setSticker((p) => ({ ...p, color: e.target.value }))}
                      className="w-8 h-8 rounded border cursor-pointer bg-transparent mt-3"
                    />
                  </div>
                )}
              </div>

              {/* Auto-crop & Aspect Presets */}
              <div className="space-y-2.5 border-t pt-3">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-[11px] uppercase tracking-wider text-muted-foreground">
                    Auto-recorte (Trim)
                  </span>
                  <ToggleSwitch
                    size="sm"
                    checked={framing.autoCrop}
                    onCheckedChange={(v) => setFraming((p) => ({ ...p, autoCrop: v }))}
                    aria-label="Activar auto-recorte"
                  />
                </div>
                {framing.autoCrop && (
                  <div className="space-y-0.5">
                    <div className="flex justify-between">
                      <span>Margen (Padding)</span>
                      <span className="tabular-nums font-medium">{framing.paddingPct}%</span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={25}
                      value={framing.paddingPct}
                      onChange={(e) =>
                        setFraming((p) => ({ ...p, paddingPct: Number(e.target.value) }))
                      }
                      className="w-full accent-primary"
                    />
                  </div>
                )}
                <div className="space-y-1.5 pt-1">
                  <span className="text-[11px] text-muted-foreground">Relación de aspecto</span>
                  <div className="grid grid-cols-4 gap-1">
                    {(
                      [
                        { id: 'original', label: 'Original' },
                        { id: '1:1', label: '1:1' },
                        { id: '4:5', label: '4:5' },
                        { id: '16:9', label: '16:9' },
                      ] as Array<{ id: AspectPreset; label: string }>
                    ).map((ap) => (
                      <button
                        key={ap.id}
                        type="button"
                        onClick={() => setFraming((p) => ({ ...p, aspectPreset: ap.id }))}
                        className={`py-1.5 rounded-lg border font-medium ${
                          framing.aspectPreset === ap.id
                            ? 'bg-primary text-primary-foreground border-primary'
                            : 'hover:bg-accent'
                        }`}
                      >
                        {ap.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      </aside>

      <CloudNodePickerModal
        open={bgPickerOpen}
        onOpenChange={setBgPickerOpen}
        title="Elegir imagen de fondo"
        acceptMimePrefix="image/"
        acceptExtensions={['.png', '.jpg', '.jpeg', '.webp']}
        initialSpaceId={node.space_id}
        onSelect={handleSelectCloudBg}
      />
    </>
  );
};
