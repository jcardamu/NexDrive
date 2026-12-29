import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import {
  Canvas as FabricCanvas,
  Circle as FabricCircle,
  FabricImage,
  FabricText,
  Group as FabricGroup,
  IText,
  Line as FabricLine,
  PencilBrush,
  Rect as FabricRect,
  Triangle as FabricTriangle,
} from 'fabric';
import {
  ArrowUpRight,
  Bold,
  Circle,
  Cloud,
  Copy,
  Eraser,
  FilePlus2,
  FilePlus,
  FileText,
  Highlighter,
  Image as ImageIcon,
  Italic,
  Loader2,
  Minus,
  MoreVertical,
  MousePointer2,
  PanelLeft,
  Pen,
  PenTool,
  Plus,
  Redo2,
  RotateCcw,
  RotateCw,
  Save,
  Scissors,
  SlidersHorizontal,
  Square,
  Stamp,
  Trash2,
  Type,
  Undo2,
  Wrench,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { api } from '@/api/client';
import { fetchAuthenticatedBlob } from '@/lib/authenticatedMedia';
import { useAuthStore } from '@/stores/authStore';
import { Dialog } from '@/components/ui/Dialog';
import { DestinationModal } from '@/components/modals/DestinationModal';
import { CloudNodePickerModal } from './CloudNodePickerModal';
import { SignaturePadModal } from './SignaturePadModal';
import { PdfToolsModal } from './PdfToolsModal';
import {
  compileStudioPdf,
  getVisualPageSize,
  inspectPdfDocument,
  type AcroFormFieldInfo,
  type StudioPage,
} from './pdfCompiler';
import type { DriveNode, PluginContext } from '@/plugins/types';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

type StudioTool =
  | 'select'
  | 'text'
  | 'pen'
  | 'highlighter'
  | 'rect'
  | 'circle'
  | 'line'
  | 'arrow'
  | 'redact_white'
  | 'redact_black';

interface PdfStudioModalProps {
  node: DriveNode;
  inlineUrl: string;
  ctx: PluginContext;
  canEdit: boolean;
  onClose: () => void;
}

const PRESET_STAMPS = [
  { label: 'APROBADO', color: '#15803d', bg: '#dcfce7' },
  { label: 'CONFIDENCIAL', color: '#b91c1c', bg: '#fee2e2' },
  { label: 'BORRADOR', color: '#b45309', bg: '#fef3c7' },
  { label: 'REVISADO', color: '#1d4ed8', bg: '#dbeafe' },
];

function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.replace('#', '');
  if (clean.length !== 6) return hex;
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export const PdfStudioModal: React.FC<PdfStudioModalProps> = ({
  node,
  inlineUrl,
  ctx,
  canEdit,
  onClose,
}) => {
  const queryClient = useQueryClient();
  const systemStatus = useAuthStore((s) => s.systemStatus);

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pages, setPages] = useState<StudioPage[]>([]);
  const [currentIdx, setCurrentIdx] = useState(0);
  const [selectedPageUids, setSelectedPageUids] = useState<Set<string>>(new Set());
  const [scale, setScale] = useState(1.15);
  const [isDirty, setIsDirty] = useState(false);
  const [saving, setSaving] = useState(false);

  // Source PDFs (original bytes kept detached-safe)
  const sourceDocsBytesRef = useRef<Uint8Array[]>([]);
  const pdfjsDocsRef = useRef<pdfjsLib.PDFDocumentProxy[]>([]);
  const isMountedRef = useRef(true);
  const [thumbnails, setThumbnails] = useState<Record<string, string>>({});

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  // AcroForms
  const [acroFields, setAcroFields] = useState<AcroFormFieldInfo[]>([]);
  const [acroValues, setAcroValues] = useState<Record<string, string | boolean>>({});
  const [flattenForm, setFlattenForm] = useState(false);

  // Active Tool & Styles
  const [tool, setTool] = useState<StudioTool>('select');
  const [strokeColor, setStrokeColor] = useState('#1d4ed8');
  const [strokeWidth, setStrokeWidth] = useState(3);
  const [opacity, setOpacity] = useState(1);
  const [fontFamily, setFontFamily] = useState('Helvetica');
  const [fontSize, setFontSize] = useState(16);
  const [fontBold, setFontBold] = useState(false);
  const [fontItalic, setFontItalic] = useState(false);

  // Undo / Redo per page uid
  const historyRef = useRef<
    Map<string, { stack: Array<Record<string, unknown> | null>; index: number }>
  >(new Map());
  const [historyVersion, setHistoryVersion] = useState(0);

  // Canvas Refs
  const canvasViewportRef = useRef<HTMLDivElement | null>(null);
  const autoFitAppliedRef = useRef(false);
  const pdfCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const fabricElRef = useRef<HTMLCanvasElement | null>(null);
  const fabricCanvasRef = useRef<FabricCanvas | null>(null);
  const isHydratingRef = useRef(false);
  const pagesRef = useRef<StudioPage[]>([]);
  pagesRef.current = pages;
  const currentIdxRef = useRef(0);
  currentIdxRef.current = currentIdx;

  // Mobile drawers & compact header menu
  const [pagesDrawerOpen, setPagesDrawerOpen] = useState(false);
  const [propsDrawerOpen, setPropsDrawerOpen] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  // Sub-modals
  const [signatureOpen, setSignatureOpen] = useState(false);
  const [cloudImgOpen, setCloudImgOpen] = useState(false);
  const [cloudMergeOpen, setCloudMergeOpen] = useState(false);
  const [toolsModalOpen, setToolsModalOpen] = useState(false);
  const [extractOpen, setExtractOpen] = useState(false);
  const [extractRange, setExtractRange] = useState('1');
  const [extracting, setExtracting] = useState(false);
  const [stampMenuOpen, setStampMenuOpen] = useState(false);
  const [saveCopyOpen, setSaveCopyOpen] = useState(false);
  const [copyName, setCopyName] = useState(() => {
    const stem = node.name.replace(/\.pdf$/i, '');
    return `${stem}_editado.pdf`;
  });
  const [copySpaceId, setCopySpaceId] = useState(node.space_id);
  const [copyParentId, setCopyParentId] = useState<string | null>(node.parent_id ?? null);
  const [copyDestOpen, setCopyDestOpen] = useState(false);
  const [draggedPageIdx, setDraggedPageIdx] = useState<number | null>(null);

  const localImgInputRef = useRef<HTMLInputElement | null>(null);

  // Load initial PDF
  useEffect(() => {
    let cancelled = false;
    autoFitAppliedRef.current = false;
    setLoading(true);
    setLoadError(null);

    const controller = new AbortController();
    fetchAuthenticatedBlob(inlineUrl, controller.signal)
      .then(({ blob }) => blob.arrayBuffer())
      .then(async (buf) => {
        if (cancelled) return;
        const rawBytes = new Uint8Array(buf);
        sourceDocsBytesRef.current = [rawBytes];

        const [inspected, pdfjsDoc] = await Promise.all([
          inspectPdfDocument(rawBytes),
          pdfjsLib.getDocument({ data: new Uint8Array(rawBytes) }).promise,
        ]);
        if (cancelled) {
          void pdfjsDoc.destroy();
          return;
        }
        pdfjsDocsRef.current = [pdfjsDoc];
        setPages(inspected.pages);
        setAcroFields(inspected.acroFields);
        const initValues: Record<string, string | boolean> = {};
        for (const f of inspected.acroFields) {
          initValues[f.name] = f.value;
        }
        setAcroValues(initValues);
        setCurrentIdx(0);
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled || (err instanceof DOMException && err.name === 'AbortError')) return;
        const msg = err instanceof Error ? err.message : '';
        const name =
          err && typeof err === 'object' && 'name' in err
            ? String((err as { name?: unknown }).name ?? '')
            : '';
        if (
          name === 'PasswordException' ||
          msg.toLowerCase().includes('password') ||
          msg.toLowerCase().includes('encrypted') ||
          msg.includes('Expected instance of')
        ) {
          setLoadError(
            'Este documento PDF está protegido con contraseña. Para editarlo en PDF Studio, descífralo primero con clic derecho → Herramientas PDF → Desbloquear.'
          );
        } else {
          setLoadError(msg || 'No se pudo cargar el PDF');
        }
        setLoading(false);
      });

    return () => {
      cancelled = true;
      controller.abort();
      for (const doc of pdfjsDocsRef.current) {
        void doc.destroy();
      }
      pdfjsDocsRef.current = [];
    };
  }, [inlineUrl]);

  // Render thumbnails lazily
  useEffect(() => {
    if (loading || pages.length === 0) return;
    let cancelled = false;

    const renderMissingThumbs = async () => {
      for (const p of pages) {
        const totalRot = (((p.baseRotation + p.rotation) % 360) + 360) % 360;
        const cacheKey = `${p.uid}:${totalRot}`;
        if (thumbnails[cacheKey]) continue;

        if (p.sourcePageIndex < 0) {
          const c = document.createElement('canvas');
          c.width = 110;
          c.height = Math.round((110 * p.canvasHeightPt) / Math.max(1, p.canvasWidthPt));
          const g = c.getContext('2d');
          if (g) {
            g.fillStyle = '#ffffff';
            g.fillRect(0, 0, c.width, c.height);
          }
          if (!cancelled) {
            setThumbnails((prev) => ({ ...prev, [cacheKey]: c.toDataURL('image/png') }));
          }
          continue;
        }

        const proxy = pdfjsDocsRef.current[p.sourceDocIndex];
        if (!proxy) continue;
        try {
          const pdfPage = await proxy.getPage(p.sourcePageIndex + 1);
          const vp1 = pdfPage.getViewport({ scale: 1, rotation: totalRot });
          const thumbScale = 120 / Math.max(1, vp1.width);
          const vp = pdfPage.getViewport({ scale: thumbScale, rotation: totalRot });
          const c = document.createElement('canvas');
          c.width = Math.max(1, Math.floor(vp.width));
          c.height = Math.max(1, Math.floor(vp.height));
          const g = c.getContext('2d');
          if (!g) continue;
          await pdfPage.render({ canvasContext: g, viewport: vp }).promise;
          if (!cancelled) {
            const url = c.toDataURL('image/png');
            setThumbnails((prev) => ({ ...prev, [cacheKey]: url }));
          }
        } catch {
          // ignore cancelled thumb
        }
      }
    };

    void renderMissingThumbs();
    return () => {
      cancelled = true;
    };
  }, [loading, pages, thumbnails]);

  const currentPage = pages[currentIdx] ?? null;

  const pushHistorySnapshot = useCallback((uid: string, json: Record<string, unknown> | null) => {
    const entry = historyRef.current.get(uid) ?? { stack: [null], index: 0 };
    const sliced = entry.stack.slice(0, entry.index + 1);
    sliced.push(json);
    if (sliced.length > 40) sliced.shift();
    historyRef.current.set(uid, { stack: sliced, index: sliced.length - 1 });
    setHistoryVersion((v) => v + 1);
  }, []);

  const syncActiveCanvasToPage = useCallback(() => {
    const fc = fabricCanvasRef.current;
    const activePage = pagesRef.current[currentIdxRef.current];
    if (!fc || !activePage) return;
    const json = fc.toJSON() as unknown as Record<string, unknown>;
    setPages((prev) =>
      prev.map((p) => (p.uid === activePage.uid ? { ...p, fabricJson: json } : p))
    );
  }, []);

  // Auto fit-to-width initial PDF scale on mobile viewports (<md)
  useEffect(() => {
    if (loading || pages.length === 0 || autoFitAppliedRef.current) return;
    if (typeof window === 'undefined' || window.innerWidth >= 768) {
      autoFitAppliedRef.current = true;
      return;
    }
    const vis = getVisualPageSize(pages[0]);
    const containerW = canvasViewportRef.current?.clientWidth || window.innerWidth;
    const availW = Math.max(240, containerW - 16);
    const fitScale = Math.min(
      2.5,
      Math.max(0.4, +(availW / Math.max(1, vis.width)).toFixed(2))
    );
    autoFitAppliedRef.current = true;
    setScale(fitScale);
  }, [loading, pages]);

  // Initialize Fabric canvas once DOM canvas exists
  useEffect(() => {
    if (loading || !fabricElRef.current) return;
    const fc = new FabricCanvas(fabricElRef.current, {
      selection: true,
      preserveObjectStacking: true,
    });
    fc.upperCanvasEl.style.touchAction = 'none';
    fc.lowerCanvasEl.style.touchAction = 'none';
    fabricCanvasRef.current = fc;

    const recordMutation = () => {
      if (isHydratingRef.current) return;
      const activePage = pagesRef.current[currentIdxRef.current];
      if (!activePage) return;
      const json = fc.toJSON() as unknown as Record<string, unknown>;
      setPages((prev) =>
        prev.map((p) => (p.uid === activePage.uid ? { ...p, fabricJson: json } : p))
      );
      pushHistorySnapshot(activePage.uid, json);
      setIsDirty(true);
    };

    fc.on('object:added', recordMutation);
    fc.on('object:modified', recordMutation);
    fc.on('object:removed', recordMutation);

    return () => {
      fc.off('object:added', recordMutation);
      fc.off('object:modified', recordMutation);
      fc.off('object:removed', recordMutation);
      void fc.dispose();
      fabricCanvasRef.current = null;
    };
  }, [loading, pushHistorySnapshot]);

  // Render active PDF page + hydrate Fabric overlay when page/scale/rotation changes
  useEffect(() => {
    if (loading || !currentPage || !pdfCanvasRef.current || !fabricCanvasRef.current) return;
    let cancelled = false;
    let renderTask: pdfjsLib.RenderTask | null = null;

    const totalRot = (((currentPage.baseRotation + currentPage.rotation) % 360) + 360) % 360;
    const visSize = getVisualPageSize(currentPage);
    const canvasW = Math.max(1, Math.round(visSize.width * scale));
    const canvasH = Math.max(1, Math.round(visSize.height * scale));

    // Render PDF background canvas
    const drawPdfBackground = async () => {
      const pdfCanvas = pdfCanvasRef.current;
      if (!pdfCanvas) return;
      const dpr = window.devicePixelRatio || 1;
      pdfCanvas.width = Math.floor(canvasW * dpr);
      pdfCanvas.height = Math.floor(canvasH * dpr);
      pdfCanvas.style.width = `${canvasW}px`;
      pdfCanvas.style.height = `${canvasH}px`;
      const context = pdfCanvas.getContext('2d');
      if (!context) return;

      if (currentPage.sourcePageIndex < 0) {
        context.setTransform(dpr, 0, 0, dpr, 0, 0);
        context.fillStyle = '#ffffff';
        context.fillRect(0, 0, canvasW, canvasH);
        return;
      }

      const proxy = pdfjsDocsRef.current[currentPage.sourceDocIndex];
      if (!proxy) return;
      const pdfPage = await proxy.getPage(currentPage.sourcePageIndex + 1);
      if (cancelled) return;
      const viewport = pdfPage.getViewport({ scale, rotation: totalRot });
      context.setTransform(dpr, 0, 0, dpr, 0, 0);
      renderTask = pdfPage.render({ canvasContext: context, viewport });
      try {
        await renderTask.promise;
      } catch {
        // cancelled on fast navigation
      }
    };

    void drawPdfBackground();

    // Update Fabric dimensions, zoom & objects
    const fc = fabricCanvasRef.current;
    fc.setDimensions({ width: canvasW, height: canvasH });
    fc.setZoom(scale);

    isHydratingRef.current = true;
    const jsonToLoad = currentPage.fabricJson;
    if (jsonToLoad) {
      void fc.loadFromJSON(jsonToLoad).then(() => {
        if (!cancelled) {
          fc.renderAll();
          isHydratingRef.current = false;
        }
      });
    } else {
      fc.clear();
      fc.renderAll();
      isHydratingRef.current = false;
    }

    return () => {
      cancelled = true;
      if (renderTask) renderTask.cancel();
    };
  }, [loading, currentPage?.uid, currentPage?.rotation, scale]);

  // Configure Fabric drawing mode & mouse interactions per selected tool
  useEffect(() => {
    const fc = fabricCanvasRef.current;
    if (!fc) return;

    if (tool === 'pen' || tool === 'highlighter') {
      fc.isDrawingMode = true;
      const brush = new PencilBrush(fc);
      if (tool === 'highlighter') {
        brush.color = hexToRgba(strokeColor === '#1d4ed8' ? '#fde047' : strokeColor, 0.35);
        brush.width = Math.max(10, strokeWidth * 3);
      } else {
        brush.color = hexToRgba(strokeColor, opacity);
        brush.width = strokeWidth;
      }
      fc.freeDrawingBrush = brush;
    } else {
      fc.isDrawingMode = false;
    }

    const onMouseDown = (opt: { scenePoint?: { x: number; y: number } }) => {
      if (tool === 'select' || tool === 'pen' || tool === 'highlighter') return;
      if (fc.getActiveObject()) return;
      const pt = opt.scenePoint;
      if (!pt) return;

      if (tool === 'text') {
        const tb = new IText('Escribe aquí', {
          left: pt.x,
          top: pt.y,
          fontFamily,
          fontSize,
          fill: strokeColor,
          fontWeight: fontBold ? 'bold' : 'normal',
          fontStyle: fontItalic ? 'italic' : 'normal',
          opacity,
        });
        fc.add(tb);
        fc.setActiveObject(tb);
        tb.enterEditing();
        setTool('select');
      } else if (tool === 'rect') {
        const rect = new FabricRect({
          left: pt.x,
          top: pt.y,
          width: 140,
          height: 80,
          fill: 'transparent',
          stroke: strokeColor,
          strokeWidth,
          opacity,
        });
        fc.add(rect);
        fc.setActiveObject(rect);
        setTool('select');
      } else if (tool === 'circle') {
        const circle = new FabricCircle({
          left: pt.x,
          top: pt.y,
          radius: 45,
          fill: 'transparent',
          stroke: strokeColor,
          strokeWidth,
          opacity,
        });
        fc.add(circle);
        fc.setActiveObject(circle);
        setTool('select');
      } else if (tool === 'line') {
        const line = new FabricLine([pt.x, pt.y, pt.x + 140, pt.y], {
          stroke: strokeColor,
          strokeWidth,
          opacity,
        });
        fc.add(line);
        fc.setActiveObject(line);
        setTool('select');
      } else if (tool === 'arrow') {
        const shaft = new FabricLine([0, 0, 120, 0], {
          stroke: strokeColor,
          strokeWidth,
        });
        const head = new FabricTriangle({
          width: 14,
          height: 16,
          fill: strokeColor,
          left: 120,
          top: 0,
          angle: 90,
          originX: 'center',
          originY: 'center',
        });
        const grp = new FabricGroup([shaft, head], {
          left: pt.x,
          top: pt.y,
          opacity,
        });
        fc.add(grp);
        fc.setActiveObject(grp);
        setTool('select');
      } else if (tool === 'redact_white' || tool === 'redact_black') {
        const redact = new FabricRect({
          left: pt.x,
          top: pt.y,
          width: 160,
          height: 36,
          fill: tool === 'redact_white' ? '#ffffff' : '#000000',
          stroke: tool === 'redact_white' ? '#cbd5e1' : '#000000',
          strokeWidth: 1,
          opacity: 1,
        });
        fc.add(redact);
        fc.setActiveObject(redact);
        setTool('select');
      }
    };

    fc.on('mouse:down', onMouseDown);
    return () => {
      fc.off('mouse:down', onMouseDown);
    };
  }, [tool, strokeColor, strokeWidth, opacity, fontFamily, fontSize, fontBold, fontItalic]);

  // Apply text style updates live to currently selected IText
  useEffect(() => {
    const fc = fabricCanvasRef.current;
    if (!fc) return;
    const active = fc.getActiveObject();
    if (active && active instanceof IText) {
      active.set({
        fontFamily,
        fontSize,
        fill: strokeColor,
        fontWeight: fontBold ? 'bold' : 'normal',
        fontStyle: fontItalic ? 'italic' : 'normal',
        opacity,
      });
      fc.renderAll();
      syncActiveCanvasToPage();
      setIsDirty(true);
    }
  }, [fontFamily, fontSize, fontBold, fontItalic, strokeColor, opacity, syncActiveCanvasToPage]);

  const handleUndo = useCallback(() => {
    const fc = fabricCanvasRef.current;
    const page = pagesRef.current[currentIdxRef.current];
    if (!fc || !page) return;
    const entry = historyRef.current.get(page.uid);
    if (!entry || entry.index <= 0) return;
    const nextIdx = entry.index - 1;
    entry.index = nextIdx;
    const targetJson = entry.stack[nextIdx] ?? null;

    isHydratingRef.current = true;
    const finish = () => {
      fc.renderAll();
      isHydratingRef.current = false;
      setPages((prev) =>
        prev.map((p) => (p.uid === page.uid ? { ...p, fabricJson: targetJson } : p))
      );
      setHistoryVersion((v) => v + 1);
    };
    if (targetJson) {
      void fc.loadFromJSON(targetJson).then(finish);
    } else {
      fc.clear();
      finish();
    }
  }, []);

  const handleRedo = useCallback(() => {
    const fc = fabricCanvasRef.current;
    const page = pagesRef.current[currentIdxRef.current];
    if (!fc || !page) return;
    const entry = historyRef.current.get(page.uid);
    if (!entry || entry.index >= entry.stack.length - 1) return;
    const nextIdx = entry.index + 1;
    entry.index = nextIdx;
    const targetJson = entry.stack[nextIdx] ?? null;

    isHydratingRef.current = true;
    const finish = () => {
      fc.renderAll();
      isHydratingRef.current = false;
      setPages((prev) =>
        prev.map((p) => (p.uid === page.uid ? { ...p, fabricJson: targetJson } : p))
      );
      setHistoryVersion((v) => v + 1);
    };
    if (targetJson) {
      void fc.loadFromJSON(targetJson).then(finish);
    } else {
      fc.clear();
      finish();
    }
  }, []);

  const deleteSelectedObject = useCallback(() => {
    const fc = fabricCanvasRef.current;
    if (!fc) return;
    const active = fc.getActiveObjects();
    if (active.length === 0) return;
    // Don't delete if editing text
    const first = active[0];
    if (first instanceof IText && first.isEditing) return;
    active.forEach((obj) => fc.remove(obj));
    fc.discardActiveObject();
    fc.renderAll();
  }, []);

  // Keyboard shortcuts (Ctrl+Z, Ctrl+Y, Delete)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT')) {
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) handleRedo();
        else handleUndo();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        handleRedo();
      } else if (e.key === 'Delete' || e.key === 'Backspace') {
        const fc = fabricCanvasRef.current;
        const active = fc?.getActiveObject();
        if (active && !(active instanceof IText && active.isEditing)) {
          e.preventDefault();
          deleteSelectedObject();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleUndo, handleRedo, deleteSelectedObject]);

  const insertImageDataUrl = async (dataUrl: string, maxW = 220) => {
    const fc = fabricCanvasRef.current;
    if (!fc) return;
    try {
      const img = await FabricImage.fromURL(dataUrl, { crossOrigin: 'anonymous' });
      const w = img.width || 200;
      const scaleFactor = w > maxW ? maxW / w : 1;
      img.set({
        left: 60,
        top: 60,
        scaleX: scaleFactor,
        scaleY: scaleFactor,
      });
      fc.add(img);
      fc.setActiveObject(img);
      fc.renderAll();
      setTool('select');
    } catch {
      toast.error('No se pudo insertar la imagen');
    }
  };

  const insertPresetStamp = (label: string, color: string, bg: string) => {
    const fc = fabricCanvasRef.current;
    if (!fc) return;
    const box = new FabricRect({
      width: 170,
      height: 44,
      rx: 8,
      ry: 8,
      fill: bg,
      stroke: color,
      strokeWidth: 3,
      originX: 'center',
      originY: 'center',
    });
    const txt = new FabricText(label, {
      fontFamily: 'Helvetica',
      fontSize: 18,
      fontWeight: 'bold',
      fill: color,
      originX: 'center',
      originY: 'center',
    });
    const grp = new FabricGroup([box, txt], {
      left: 120,
      top: 120,
      angle: -12,
      opacity: 0.9,
    });
    fc.add(grp);
    fc.setActiveObject(grp);
    fc.renderAll();
    setStampMenuOpen(false);
    setTool('select');
  };

  const handleInsertCloudImage = async (imgNode: DriveNode) => {
    const { blob } = await fetchAuthenticatedBlob(api.getNodeDownloadUrl(imgNode.id, true));
    const reader = new FileReader();
    const dataUrl = await new Promise<string>((resolve, reject) => {
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(new Error('Error leyendo imagen'));
      reader.readAsDataURL(blob);
    });
    await insertImageDataUrl(dataUrl);
  };

  // Page Manager actions
  const rotateTargetPages = (delta: number) => {
    syncActiveCanvasToPage();
    const targets =
      selectedPageUids.size > 0
        ? selectedPageUids
        : currentPage
        ? new Set([currentPage.uid])
        : new Set<string>();
    if (targets.size === 0) return;

    setPages((prev) =>
      prev.map((p) => {
        if (!targets.has(p.uid)) return p;
        const nextRot = (((p.rotation + delta) % 360) + 360) % 360;
        const updated = { ...p, rotation: nextRot };
        const vis = getVisualPageSize(updated);
        return { ...updated, canvasWidthPt: vis.width, canvasHeightPt: vis.height };
      })
    );
    setIsDirty(true);
  };

  const duplicateCurrentPage = (idx: number) => {
    syncActiveCanvasToPage();
    const target = pages[idx];
    if (!target) return;
    const copy: StudioPage = {
      ...target,
      uid: `dup-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      fabricJson: target.fabricJson ? JSON.parse(JSON.stringify(target.fabricJson)) : null,
    };
    setPages((prev) => {
      const next = [...prev];
      next.splice(idx + 1, 0, copy);
      return next;
    });
    setCurrentIdx(idx + 1);
    setIsDirty(true);
  };

  const deletePageAt = (idx: number) => {
    if (pages.length <= 1) {
      toast.info('El PDF debe tener al menos una página');
      return;
    }
    const uid = pages[idx].uid;
    setPages((prev) => prev.filter((_, i) => i !== idx));
    setSelectedPageUids((prev) => {
      const n = new Set(prev);
      n.delete(uid);
      return n;
    });
    if (currentIdx >= pages.length - 1) {
      setCurrentIdx(Math.max(0, pages.length - 2));
    }
    setIsDirty(true);
  };

  const insertBlankPage = () => {
    syncActiveCanvasToPage();
    const ref = currentPage;
    const w = ref?.mediaWidthPt ?? 595.28;
    const h = ref?.mediaHeightPt ?? 841.89;
    const blank: StudioPage = {
      uid: `blank-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      sourceDocIndex: 0,
      sourcePageIndex: -1,
      mediaWidthPt: w,
      mediaHeightPt: h,
      baseRotation: 0,
      rotation: 0,
      fabricJson: null,
      canvasWidthPt: w,
      canvasHeightPt: h,
    };
    setPages((prev) => {
      const next = [...prev];
      next.splice(currentIdx + 1, 0, blank);
      return next;
    });
    setCurrentIdx(currentIdx + 1);
    setIsDirty(true);
  };

  const handleMergeCloudPdf = async (pdfNode: DriveNode) => {
    const { blob } = await fetchAuthenticatedBlob(api.getNodeDownloadUrl(pdfNode.id, true));
    const buf = await blob.arrayBuffer();
    const rawBytes = new Uint8Array(buf);
    const docIdx = sourceDocsBytesRef.current.length;
    sourceDocsBytesRef.current.push(rawBytes);

    const [inspected, pdfjsDoc] = await Promise.all([
      inspectPdfDocument(rawBytes),
      pdfjsLib.getDocument({ data: new Uint8Array(rawBytes) }).promise,
    ]);
    if (!isMountedRef.current) {
      void pdfjsDoc.destroy();
      return;
    }
    pdfjsDocsRef.current.push(pdfjsDoc);

    const appended: StudioPage[] = inspected.pages.map((p, idx) => ({
      ...p,
      uid: `m${docIdx}-${idx}-${Math.random().toString(36).slice(2, 7)}`,
      sourceDocIndex: docIdx,
    }));

    setPages((prev) => [...prev, ...appended]);
    setIsDirty(true);
    toast.success(`Se añadieron ${appended.length} páginas de "${pdfNode.name}"`);
  };

  const handleExtractPages = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!extractRange.trim()) return;
    setExtracting(true);
    try {
      await api.pdfExtract({
        node_id: node.id,
        page_range: extractRange.trim(),
      });
      toast.success('Extracción de páginas encolada en tu nube');
      void queryClient.invalidateQueries({ queryKey: ['jobs'] });
      setExtractOpen(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error al extraer páginas');
    } finally {
      setExtracting(false);
    }
  };

  const handleSave = async (
    mode: 'replace' | 'copy',
    targetSpaceId?: string,
    targetParentId?: string | null,
    filename?: string
  ) => {
    const fcActive = fabricCanvasRef.current;
    if (fcActive) {
      const activeObj = fcActive.getActiveObject();
      if (activeObj && activeObj instanceof IText && activeObj.isEditing) {
        activeObj.exitEditing();
      }
      fcActive.discardActiveObject();
      fcActive.renderAll();
    }
    syncActiveCanvasToPage();
    setSaving(true);
    try {
      const latestPages = pagesRef.current.map((p) => {
        if (currentPage && p.uid === currentPage.uid && fabricCanvasRef.current) {
          return {
            ...p,
            fabricJson: fabricCanvasRef.current.toJSON() as unknown as Record<string, unknown>,
          };
        }
        return p;
      });
      const compiledBytes = await compileStudioPdf({
        sourceDocsBytes: sourceDocsBytesRef.current,
        pages: latestPages,
        acroValues,
        flattenForm,
      });
      const blob = new Blob([new Uint8Array(compiledBytes)], { type: 'application/pdf' });

      if (mode === 'replace') {
        await ctx.saveNodeContent(node, blob, {
          conflictStrategy: 'replace',
          mimeType: 'application/pdf',
        });
        toast.success('Nueva versión del PDF guardada');
      } else {
        const chunkBytes = (systemStatus?.max_upload_chunk_mb ?? 10) * 1024 * 1024;
        const session = await api.createUploadSession({
          space_id: targetSpaceId ?? node.space_id,
          parent_id: targetParentId !== undefined ? targetParentId : node.parent_id,
          relative_path: '',
          filename: filename || copyName || 'documento.pdf',
          mime_type: 'application/pdf',
          total_size: blob.size,
          chunk_size: chunkBytes,
          conflict_strategy: 'rename',
        });
        for (let i = 0; i < session.total_chunks; i++) {
          const start = i * session.chunk_size;
          const end = Math.min(blob.size, start + session.chunk_size);
          await api.uploadChunk(session.id, i, blob.slice(start, end));
        }
        await api.completeUploadSession(session.id);
        void queryClient.invalidateQueries({ queryKey: ['nodes'] });
        void queryClient.invalidateQueries({ queryKey: ['spaces'] });
        void queryClient.invalidateQueries({ queryKey: ['auth', 'me'] });
        toast.success(`Copia "${filename || copyName}" guardada`);
      }

      setIsDirty(false);
      setSaveCopyOpen(false);
      onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error compilando o guardando PDF');
    } finally {
      setSaving(false);
    }
  };

  const handleAttemptClose = () => {
    if (isDirty) {
      const ok = window.confirm(
        'Tienes cambios sin guardar en el PDF. ¿Salir y descartar los cambios?'
      );
      if (!ok) return;
    }
    onClose();
  };

  const currentHistory = useMemo(() => {
    if (!currentPage) return { canUndo: false, canRedo: false };
    const entry = historyRef.current.get(currentPage.uid);
    return {
      canUndo: Boolean(entry && entry.index > 0),
      canRedo: Boolean(entry && entry.index < entry.stack.length - 1),
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentPage?.uid, historyVersion]);

  // Active page AcroForm widgets (only for original primary doc pages without user rotation mismatch)
  const activePageAcroWidgets = useMemo(() => {
    if (!currentPage || currentPage.sourceDocIndex !== 0 || currentPage.sourcePageIndex < 0) {
      return [];
    }
    const list: Array<{
      field: AcroFormFieldInfo;
      widget: AcroFormFieldInfo['widgets'][number];
    }> = [];
    for (const f of acroFields) {
      for (const w of f.widgets) {
        if (w.pageIndex === currentPage.sourcePageIndex) {
          list.push({ field: f, widget: w });
        }
      }
    }
    return list;
  }, [acroFields, currentPage]);

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-background text-foreground">
      <input
        ref={localImgInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/svg+xml"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (!f) return;
          const r = new FileReader();
          r.onload = () => void insertImageDataUrl(String(r.result));
          r.readAsDataURL(f);
          e.target.value = '';
        }}
      />

      {/* Top Primary Header */}
      <header className="h-14 border-b bg-card px-2 sm:px-4 flex items-center justify-between gap-1.5 sm:gap-3 shrink-0">
        <div className="flex items-center gap-1.5 sm:gap-3 min-w-0 flex-1">
          <button
            type="button"
            onClick={handleAttemptClose}
            className="p-2 rounded-xl hover:bg-accent text-muted-foreground hover:text-foreground shrink-0 min-w-[36px] min-h-[36px] flex items-center justify-center"
            title="Cerrar Editor de PDF"
            aria-label="Cerrar Editor de PDF"
          >
            <X className="w-5 h-5" />
          </button>
          <div className="min-w-0">
            <h2 className="text-xs sm:text-sm font-semibold truncate flex items-center gap-1.5 sm:gap-2">
              <span className="hidden sm:inline shrink-0">Editor de PDF —</span>
              <span className="truncate">{node.name}</span>
              {isDirty && (
                <span className="hidden sm:inline text-[10px] px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-600 dark:text-amber-400 font-semibold shrink-0">
                  Sin guardar
                </span>
              )}
              {isDirty && (
                <span
                  className="sm:hidden w-2 h-2 rounded-full bg-amber-500 shrink-0"
                  title="Sin guardar"
                />
              )}
            </h2>
            <p className="text-[11px] text-muted-foreground truncate">
              <span className="sm:hidden">
                {pages.length > 0 ? currentIdx + 1 : 0}/{pages.length} págs
              </span>
              <span className="hidden sm:inline">
                Página {pages.length > 0 ? currentIdx + 1 : 0} de {pages.length}
                {acroFields.length > 0 && ` · ${acroFields.length} campos AcroForm`}
              </span>
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1 sm:gap-2 shrink-0">
          {/* Mobile drawer toggles */}
          <button
            type="button"
            onClick={() => {
              setPropsDrawerOpen(false);
              setMobileMenuOpen(false);
              setPagesDrawerOpen((v) => !v);
            }}
            className={`md:hidden inline-flex items-center justify-center gap-1 p-2 rounded-xl border text-xs font-medium shrink-0 min-w-[36px] min-h-[36px] ${
              pagesDrawerOpen ? 'bg-primary/10 border-primary text-primary' : 'hover:bg-accent'
            }`}
            title="Páginas"
            aria-label="Páginas"
          >
            <PanelLeft className="w-4 h-4" />
          </button>

          <button
            type="button"
            onClick={() => {
              setPagesDrawerOpen(false);
              setMobileMenuOpen(false);
              setPropsDrawerOpen((v) => !v);
            }}
            className={`md:hidden inline-flex items-center justify-center gap-1 p-2 rounded-xl border text-xs font-medium shrink-0 min-w-[36px] min-h-[36px] ${
              propsDrawerOpen ? 'bg-primary/10 border-primary text-primary' : 'hover:bg-accent'
            }`}
            title="Ajustes"
            aria-label="Ajustes"
          >
            <SlidersHorizontal className="w-4 h-4" />
          </button>

          <button
            type="button"
            onClick={() => setToolsModalOpen(true)}
            className="hidden sm:inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-medium hover:bg-accent shrink-0"
            title="Herramientas"
          >
            <Wrench className="w-3.5 h-3.5 text-primary" />
            Herramientas
          </button>

          <button
            type="button"
            disabled={saving || loading}
            onClick={() => setSaveCopyOpen(true)}
            className="hidden md:inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-medium hover:bg-accent disabled:opacity-50 shrink-0"
            title="Guardar como copia..."
          >
            <Copy className="w-3.5 h-3.5" />
            Guardar como copia...
          </button>

          {/* Compact mobile overflow menu for secondary actions */}
          <div className="relative md:hidden">
            <button
              type="button"
              onClick={() => setMobileMenuOpen((v) => !v)}
              className="p-2 rounded-xl border hover:bg-accent shrink-0 min-w-[36px] min-h-[36px] flex items-center justify-center"
              title="Más opciones"
              aria-label="Más opciones"
            >
              <MoreVertical className="w-4 h-4" />
            </button>
            {mobileMenuOpen && (
              <>
                <div
                  className="fixed inset-0 z-40"
                  onClick={() => setMobileMenuOpen(false)}
                />
                <div className="absolute right-0 top-full mt-1 z-50 w-52 rounded-xl border bg-popover p-1.5 shadow-xl space-y-1 text-xs">
                  <button
                    type="button"
                    onClick={() => {
                      setMobileMenuOpen(false);
                      setToolsModalOpen(true);
                    }}
                    className="sm:hidden w-full flex items-center gap-2 px-3 py-2 rounded-lg hover:bg-accent text-left font-medium"
                  >
                    <Wrench className="w-4 h-4 text-primary" />
                    Herramientas PDF
                  </button>
                  <button
                    type="button"
                    disabled={saving || loading}
                    onClick={() => {
                      setMobileMenuOpen(false);
                      setSaveCopyOpen(true);
                    }}
                    className="w-full flex items-center gap-2 px-3 py-2 rounded-lg hover:bg-accent text-left font-medium disabled:opacity-50"
                  >
                    <Copy className="w-4 h-4" />
                    Guardar como copia...
                  </button>
                </div>
              </>
            )}
          </div>

          {canEdit && (
            <button
              type="button"
              disabled={saving || loading}
              onClick={() => void handleSave('replace')}
              className="inline-flex items-center gap-1.5 px-2.5 sm:px-3.5 py-2 sm:py-1.5 rounded-xl bg-primary text-primary-foreground text-xs font-semibold hover:opacity-95 disabled:opacity-50 shrink-0 min-h-[36px]"
              title="Guardar"
            >
              {saving ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
              ) : (
                <Save className="w-3.5 h-3.5 shrink-0" />
              )}
              <span className="hidden min-[350px]:inline">Guardar</span>
            </button>
          )}
        </div>
      </header>

      {/* Editing Tools Ribbon */}
      <div className="border-b bg-card/80 px-2 sm:px-4 py-1.5 sm:py-2 flex items-center gap-1.5 text-xs shrink-0 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden touch-pan-x md:flex-wrap md:overflow-x-visible">
        {/* Core Tools */}
        {(
          [
            { id: 'select', label: 'Seleccionar', icon: <MousePointer2 className="w-4 h-4 md:w-3.5 md:h-3.5" /> },
            { id: 'text', label: 'Texto', icon: <Type className="w-4 h-4 md:w-3.5 md:h-3.5" /> },
            { id: 'pen', label: 'Dibujar', icon: <Pen className="w-4 h-4 md:w-3.5 md:h-3.5" /> },
            { id: 'highlighter', label: 'Resaltar', icon: <Highlighter className="w-4 h-4 md:w-3.5 md:h-3.5" /> },
            { id: 'rect', label: 'Rectángulo', icon: <Square className="w-4 h-4 md:w-3.5 md:h-3.5" /> },
            { id: 'circle', label: 'Círculo', icon: <Circle className="w-4 h-4 md:w-3.5 md:h-3.5" /> },
            { id: 'line', label: 'Línea', icon: <Minus className="w-4 h-4 md:w-3.5 md:h-3.5" /> },
            { id: 'arrow', label: 'Flecha', icon: <ArrowUpRight className="w-4 h-4 md:w-3.5 md:h-3.5" /> },
            { id: 'redact_white', label: 'Corrector', icon: <Eraser className="w-4 h-4 md:w-3.5 md:h-3.5" /> },
            { id: 'redact_black', label: 'Censura', icon: <Square className="w-4 h-4 md:w-3.5 md:h-3.5 fill-current" /> },
          ] as const
        ).map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => setTool(t.id)}
            title={t.label}
            className={`inline-flex items-center justify-center gap-1 px-2.5 py-1.5 rounded-lg font-medium transition-colors shrink-0 min-h-[40px] min-w-[40px] md:min-h-0 md:min-w-0 ${
              tool === t.id
                ? 'bg-primary text-primary-foreground'
                : 'hover:bg-accent text-muted-foreground hover:text-foreground'
            }`}
          >
            {t.icon}
            <span className="hidden xl:inline">{t.label}</span>
          </button>
        ))}

        <div className="w-px h-5 bg-border mx-0.5 md:mx-1 shrink-0" />

        {/* Insert Image / Stamp */}
        <div className="relative shrink-0">
          <button
            type="button"
            onClick={() => setStampMenuOpen((o) => !o)}
            className="inline-flex items-center justify-center gap-1 px-2.5 py-1.5 rounded-lg hover:bg-accent font-medium shrink-0 min-h-[40px] md:min-h-0 whitespace-nowrap"
            title="Imagen / Sello"
          >
            <ImageIcon className="w-4 h-4 md:w-3.5 md:h-3.5 text-sky-500 shrink-0" />
            <span className="hidden sm:inline">Imagen / Sello</span>
          </button>
          {stampMenuOpen && (
            <div className="fixed sm:absolute left-4 sm:left-0 top-28 sm:top-full mt-1 z-50 w-56 sm:w-52 rounded-xl border bg-popover p-1.5 shadow-xl space-y-1">
              <button
                type="button"
                onClick={() => {
                  setStampMenuOpen(false);
                  localImgInputRef.current?.click();
                }}
                className="w-full flex items-center gap-2 px-3 py-2 sm:py-1.5 rounded-lg hover:bg-accent text-left"
              >
                <ImageIcon className="w-3.5 h-3.5" /> Desde mi equipo...
              </button>
              <button
                type="button"
                onClick={() => {
                  setStampMenuOpen(false);
                  setCloudImgOpen(true);
                }}
                className="w-full flex items-center gap-2 px-3 py-2 sm:py-1.5 rounded-lg hover:bg-accent text-left"
              >
                <Cloud className="w-3.5 h-3.5 text-primary" /> Desde NexDrive...
              </button>
              <div className="border-t my-1 pt-1">
                <p className="px-3 py-1 text-[10px] font-semibold uppercase text-muted-foreground flex items-center gap-1">
                  <Stamp className="w-3 h-3" /> Sellos rápidos
                </p>
                {PRESET_STAMPS.map((st) => (
                  <button
                    key={st.label}
                    type="button"
                    onClick={() => insertPresetStamp(st.label, st.color, st.bg)}
                    className="w-full px-3 py-2 sm:py-1.5 rounded-lg hover:bg-accent text-left font-bold"
                    style={{ color: st.color }}
                  >
                    {st.label}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Signature Pad */}
        <button
          type="button"
          onClick={() => setSignatureOpen(true)}
          className="inline-flex items-center justify-center gap-1 px-2.5 py-1.5 rounded-lg hover:bg-accent font-medium text-primary shrink-0 min-h-[40px] md:min-h-0 whitespace-nowrap"
        >
          <PenTool className="w-4 h-4 md:w-3.5 md:h-3.5 shrink-0" />
          <span>Firmar</span>
        </button>

        <div className="hidden md:block w-px h-5 bg-border mx-1 shrink-0" />

        {/* Style Controls: inline on desktop (md+), moved to Ajustes bottom-sheet on mobile */}
        <div className="hidden md:flex items-center gap-1.5">
          <input
            type="color"
            value={strokeColor}
            onChange={(e) => setStrokeColor(e.target.value)}
            title="Color"
            className="w-7 h-7 rounded-lg border bg-background p-0.5 cursor-pointer"
          />

          <select
            value={fontFamily}
            onChange={(e) => setFontFamily(e.target.value)}
            className="rounded-lg border bg-background px-2 py-1 text-xs"
            title="Fuente"
          >
            <option value="Helvetica">Helvetica</option>
            <option value="Times New Roman">Times</option>
            <option value="Courier New">Courier</option>
            <option value="Georgia">Georgia</option>
          </select>

          <input
            type="number"
            min={8}
            max={72}
            value={fontSize}
            onChange={(e) => setFontSize(Number(e.target.value) || 14)}
            title="Tamaño de texto"
            className="w-14 rounded-lg border bg-background px-2 py-1 text-xs"
          />

          <button
            type="button"
            onClick={() => setFontBold((b) => !b)}
            className={`p-1.5 rounded-lg ${fontBold ? 'bg-primary text-primary-foreground' : 'hover:bg-accent'}`}
            title="Negrita"
          >
            <Bold className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => setFontItalic((i) => !i)}
            className={`p-1.5 rounded-lg ${fontItalic ? 'bg-primary text-primary-foreground' : 'hover:bg-accent'}`}
            title="Cursiva"
          >
            <Italic className="w-3.5 h-3.5" />
          </button>

          <label className="flex items-center gap-1 text-[11px] text-muted-foreground ml-1" title="Grosor de trazo">
            <span>Grosor</span>
            <input
              type="range"
              min={1}
              max={20}
              value={strokeWidth}
              onChange={(e) => setStrokeWidth(Number(e.target.value))}
              className="w-16 accent-primary"
            />
          </label>

          <label className="flex items-center gap-2 text-[11px] text-muted-foreground ml-1" title="Opacidad">
            <span className="whitespace-nowrap">Opacidad</span>
            <input
              type="range"
              min={0.1}
              max={1}
              step={0.1}
              value={opacity}
              onChange={(e) => setOpacity(Number(e.target.value))}
              className="w-16 accent-primary"
            />
            <span className="tabular-nums font-medium min-w-[2.75rem] text-right">
              {Math.round(opacity * 100)}%
            </span>
          </label>
        </div>

        <div className="w-px h-5 bg-border mx-0.5 md:mx-1 shrink-0" />

        {/* Undo / Redo / Delete Selected */}
        <button
          type="button"
          disabled={!currentHistory.canUndo}
          onClick={handleUndo}
          title="Deshacer (Ctrl+Z)"
          className="inline-flex items-center justify-center p-1.5 rounded-lg hover:bg-accent disabled:opacity-35 shrink-0 min-h-[40px] min-w-[40px] md:min-h-0 md:min-w-0"
        >
          <Undo2 className="w-4 h-4" />
        </button>
        <button
          type="button"
          disabled={!currentHistory.canRedo}
          onClick={handleRedo}
          title="Rehacer (Ctrl+Y)"
          className="inline-flex items-center justify-center p-1.5 rounded-lg hover:bg-accent disabled:opacity-35 shrink-0 min-h-[40px] min-w-[40px] md:min-h-0 md:min-w-0"
        >
          <Redo2 className="w-4 h-4" />
        </button>
        <button
          type="button"
          onClick={deleteSelectedObject}
          title="Eliminar elemento seleccionado (Supr)"
          className="inline-flex items-center justify-center p-1.5 rounded-lg hover:bg-accent text-destructive shrink-0 min-h-[40px] min-w-[40px] md:min-h-0 md:min-w-0"
        >
          <Trash2 className="w-4 h-4" />
        </button>

        {acroFields.length > 0 && (
          <div className="hidden md:flex items-center">
            <div className="w-px h-5 bg-border mx-1" />
            <label
              className="inline-flex items-center gap-1.5 px-2 py-1 rounded-lg border bg-muted/40 cursor-pointer"
              title="Convertir campos de formulario en contenido estático no editable"
            >
              <input
                type="checkbox"
                checked={flattenForm}
                onChange={(e) => {
                  setFlattenForm(e.target.checked);
                  setIsDirty(true);
                }}
                className="rounded border"
              />
              <span className="font-medium">Aplanar PDF</span>
            </label>
          </div>
        )}

        {/* Zoom Controls */}
        <div className="md:ml-auto flex items-center gap-0.5 sm:gap-1 shrink-0 pl-1">
          <button
            type="button"
            onClick={() => setScale((s) => Math.max(0.4, +(s - 0.15).toFixed(2)))}
            className="inline-flex items-center justify-center p-1.5 rounded-lg hover:bg-accent shrink-0 min-h-[40px] min-w-[36px] md:min-h-0 md:min-w-0"
            title="Alejar"
          >
            <ZoomOut className="w-4 h-4" />
          </button>
          <span className="text-[11px] font-semibold tabular-nums min-w-[42px] text-center shrink-0">
            {Math.round(scale * 100)}%
          </span>
          <button
            type="button"
            onClick={() => setScale((s) => Math.min(2.5, +(s + 0.15).toFixed(2)))}
            className="inline-flex items-center justify-center p-1.5 rounded-lg hover:bg-accent shrink-0 min-h-[40px] min-w-[36px] md:min-h-0 md:min-w-0"
            title="Acercar"
          >
            <ZoomIn className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Body: Left Page Manager + Center Canvas */}
      <div className="flex-1 min-h-0 flex relative">
        {/* Mobile Backdrop for Left Pages Drawer */}
        {pagesDrawerOpen && (
          <div
            className="fixed inset-0 z-40 bg-black/50 backdrop-blur-[1px] md:hidden"
            onClick={() => setPagesDrawerOpen(false)}
          />
        )}

        {/* Left Page Manager (drawer on <md, static sidebar on md+) */}
        <aside
          className={`${
            pagesDrawerOpen
              ? 'fixed inset-y-0 left-0 z-50 w-72 max-w-[85vw] flex bg-card shadow-2xl border-r'
              : 'hidden md:flex md:w-56 border-r bg-card/60'
          } flex-col shrink-0`}
        >
          <div className="p-2.5 border-b space-y-2 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-[11px] uppercase tracking-wider text-muted-foreground">
                Páginas ({pages.length})
              </span>
              <div className="flex items-center gap-0.5">
                <button
                  type="button"
                  onClick={() => rotateTargetPages(-90)}
                  title="Rotar 90° izquierda"
                  className="p-1.5 md:p-1 rounded hover:bg-accent"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => rotateTargetPages(90)}
                  title="Rotar 90° derecha"
                  className="p-1.5 md:p-1 rounded hover:bg-accent"
                >
                  <RotateCw className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => rotateTargetPages(180)}
                  title="Rotar 180°"
                  className="px-1.5 md:px-1 py-1 md:py-0.5 rounded hover:bg-accent text-[10px] font-bold"
                >
                  180°
                </button>
                <button
                  type="button"
                  onClick={() => setPagesDrawerOpen(false)}
                  title="Cerrar panel de páginas"
                  className="md:hidden p-1.5 ml-1 rounded-lg hover:bg-accent text-muted-foreground"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-1">
              <button
                type="button"
                onClick={insertBlankPage}
                className="flex items-center justify-center gap-1 px-2 py-1.5 rounded-lg border hover:bg-accent text-[11px]"
                title="Insertar página en blanco"
              >
                <FilePlus className="w-3.5 h-3.5" /> En blanco
              </button>
              <button
                type="button"
                onClick={() => {
                  setExtractRange(`${currentIdx + 1}`);
                  setExtractOpen(true);
                }}
                className="flex items-center justify-center gap-1 px-2 py-1.5 rounded-lg border hover:bg-accent text-[11px]"
                title="Extraer rango de páginas"
              >
                <Scissors className="w-3.5 h-3.5" /> Extraer
              </button>
            </div>

            <button
              type="button"
              onClick={() => setCloudMergeOpen(true)}
              className="w-full flex items-center justify-center gap-1.5 px-2 py-1.5 rounded-lg border border-dashed border-primary/50 text-primary hover:bg-primary/10 text-[11px] font-medium"
            >
              <Plus className="w-3.5 h-3.5" /> Añadir otro PDF desde mi nube
            </button>
          </div>

          <div className="flex-1 overflow-y-auto p-2.5 space-y-2.5">
            {pages.map((p, idx) => {
              const totalRot = (((p.baseRotation + p.rotation) % 360) + 360) % 360;
              const thumbUrl = thumbnails[`${p.uid}:${totalRot}`];
              const isCurrent = idx === currentIdx;
              const isChecked = selectedPageUids.has(p.uid);

              return (
                <div
                  key={p.uid}
                  draggable
                  onDragStart={() => setDraggedPageIdx(idx)}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => {
                    e.preventDefault();
                    if (draggedPageIdx === null || draggedPageIdx === idx) return;
                    syncActiveCanvasToPage();
                    setPages((prev) => {
                      const next = [...prev];
                      const [moved] = next.splice(draggedPageIdx, 1);
                      next.splice(idx, 0, moved);
                      return next;
                    });
                    setCurrentIdx(idx);
                    setDraggedPageIdx(null);
                    setIsDirty(true);
                  }}
                  onClick={() => {
                    syncActiveCanvasToPage();
                    setCurrentIdx(idx);
                    if (typeof window !== 'undefined' && window.innerWidth < 768) {
                      setPagesDrawerOpen(false);
                    }
                  }}
                  className={`group relative rounded-xl border p-2 cursor-pointer transition-all ${
                    isCurrent
                      ? 'border-primary ring-2 ring-primary/30 bg-primary/5'
                      : 'bg-background hover:border-primary/40'
                  }`}
                >
                  <div className="flex items-center justify-between mb-1.5 text-[11px]">
                    <label
                      className="flex items-center gap-1.5 cursor-pointer"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <input
                        type="checkbox"
                        checked={isChecked}
                        onChange={(e) => {
                          setSelectedPageUids((prev) => {
                            const n = new Set(prev);
                            if (e.target.checked) n.add(p.uid);
                            else n.delete(p.uid);
                            return n;
                          });
                        }}
                        className="rounded border"
                      />
                      <span className="font-semibold">Pág. {idx + 1}</span>
                    </label>
                    <div className="flex items-center gap-0.5 opacity-100 md:opacity-0 md:group-hover:opacity-100 transition-opacity">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          duplicateCurrentPage(idx);
                        }}
                        className="p-1 rounded hover:bg-accent"
                        title="Duplicar página"
                      >
                        <FilePlus2 className="w-3 h-3" />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          deletePageAt(idx);
                        }}
                        className="p-1 rounded hover:bg-accent text-destructive"
                        title="Eliminar página"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    </div>
                  </div>

                  <div className="h-28 rounded-lg border bg-white flex items-center justify-center overflow-hidden">
                    {thumbUrl ? (
                      <img
                        src={thumbUrl}
                        alt={`Página ${idx + 1}`}
                        loading="lazy"
                        decoding="async"
                        className="max-h-full max-w-full object-contain"
                        draggable={false}
                      />
                    ) : (
                      <FileText className="w-5 h-5 text-muted-foreground opacity-40" />
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </aside>

        {/* Center Interactive PDF + Fabric Canvas */}
        <div
          ref={canvasViewportRef}
          className="flex-1 overflow-auto bg-neutral-900/15 dark:bg-black/40 flex justify-center items-start p-2 sm:p-4 md:p-8"
        >
          {loading ? (
            <div className="flex items-center gap-2 text-sm text-muted-foreground my-auto">
              <Loader2 className="w-5 h-5 animate-spin" /> Cargando Editor de PDF...
            </div>
          ) : loadError ? (
            <div className="my-auto max-w-md text-center space-y-3 rounded-xl border bg-card p-6 shadow-sm">
              <p className="text-sm text-destructive font-medium">{loadError}</p>
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 rounded-lg border hover:bg-accent text-xs font-medium"
              >
                Cerrar editor
              </button>
            </div>
          ) : currentPage ? (
            <div className="relative shadow-2xl bg-white rounded">
              <canvas ref={pdfCanvasRef} className="block rounded" />

              {/* Fabric Interactive Layer */}
              <div className="absolute inset-0 touch-none [&_canvas]:touch-none">
                <canvas ref={fabricElRef} className="touch-none" />
              </div>

              {/* Interactive AcroForm Overlay Fields */}
              {activePageAcroWidgets.length > 0 && currentPage.rotation === 0 && (
                <div className="absolute inset-0 pointer-events-none">
                  {activePageAcroWidgets.map(({ field, widget }, wIdx) => {
                    const leftPx = widget.x * scale;
                    const topPx = (widget.pageHeight - widget.y - widget.height) * scale;
                    const widthPx = Math.max(16, widget.width * scale);
                    const heightPx = Math.max(16, widget.height * scale);
                    const val = acroValues[field.name];

                    return (
                      <div
                        key={`${field.name}-${wIdx}`}
                        style={{
                          left: leftPx,
                          top: topPx,
                          width: widthPx,
                          height: heightPx,
                        }}
                        className="absolute pointer-events-auto"
                      >
                        {field.kind === 'checkbox' ? (
                          <input
                            type="checkbox"
                            checked={Boolean(val)}
                            onChange={(e) => {
                              setAcroValues((prev) => ({
                                ...prev,
                                [field.name]: e.target.checked,
                              }));
                              setIsDirty(true);
                            }}
                            className="w-full h-full accent-primary cursor-pointer"
                            title={field.name}
                          />
                        ) : field.kind === 'dropdown' || field.kind === 'radio' ? (
                          <select
                            value={String(val ?? '')}
                            onChange={(e) => {
                              setAcroValues((prev) => ({
                                ...prev,
                                [field.name]: e.target.value,
                              }));
                              setIsDirty(true);
                            }}
                            className="w-full h-full bg-blue-50/90 border border-blue-400 text-neutral-900 text-xs px-1 rounded-xs"
                            title={field.name}
                          >
                            <option value="">—</option>
                            {(field.options ?? []).map((opt) => (
                              <option key={opt} value={opt}>
                                {opt}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <input
                            type="text"
                            value={String(val ?? '')}
                            onChange={(e) => {
                              setAcroValues((prev) => ({
                                ...prev,
                                [field.name]: e.target.value,
                              }));
                              setIsDirty(true);
                            }}
                            className="w-full h-full bg-blue-50/80 border border-blue-400/70 text-neutral-900 text-xs px-1 rounded-xs focus:bg-white focus:outline-none focus:ring-1 focus:ring-primary"
                            title={field.name}
                          />
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          ) : null}
        </div>

        {/* Mobile Right Properties Bottom-Sheet Drawer */}
        {propsDrawerOpen && (
          <>
            <div
              className="fixed inset-0 z-40 bg-black/50 backdrop-blur-[1px] md:hidden"
              onClick={() => setPropsDrawerOpen(false)}
            />
            <aside className="fixed inset-x-0 bottom-0 z-50 max-h-[75dvh] overflow-y-auto rounded-t-2xl border-t bg-card shadow-2xl p-4 space-y-4 text-xs md:hidden">
              <div className="flex items-center justify-between border-b pb-2.5">
                <span className="font-semibold text-sm flex items-center gap-2">
                  <SlidersHorizontal className="w-4 h-4 text-primary" />
                  Propiedades y estilo
                </span>
                <button
                  type="button"
                  onClick={() => setPropsDrawerOpen(false)}
                  className="p-1.5 rounded-lg hover:bg-accent text-muted-foreground"
                  aria-label="Cerrar ajustes"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <label className="space-y-1">
                  <span className="text-[11px] text-muted-foreground block">Color</span>
                  <div className="flex items-center gap-2">
                    <input
                      type="color"
                      value={strokeColor}
                      onChange={(e) => setStrokeColor(e.target.value)}
                      className="w-10 h-9 rounded-lg border bg-background p-0.5 cursor-pointer"
                    />
                    <span className="font-mono text-[11px] uppercase">{strokeColor}</span>
                  </div>
                </label>

                <label className="space-y-1">
                  <span className="text-[11px] text-muted-foreground block">Tamaño texto</span>
                  <input
                    type="number"
                    min={8}
                    max={72}
                    value={fontSize}
                    onChange={(e) => setFontSize(Number(e.target.value) || 14)}
                    className="w-full h-9 rounded-lg border bg-background px-2.5 text-xs"
                  />
                </label>
              </div>

              <div className="flex items-end gap-2">
                <label className="flex-1 space-y-1">
                  <span className="text-[11px] text-muted-foreground block">Fuente</span>
                  <select
                    value={fontFamily}
                    onChange={(e) => setFontFamily(e.target.value)}
                    className="w-full h-9 rounded-lg border bg-background px-2.5 text-xs"
                  >
                    <option value="Helvetica">Helvetica</option>
                    <option value="Times New Roman">Times</option>
                    <option value="Courier New">Courier</option>
                    <option value="Georgia">Georgia</option>
                  </select>
                </label>
                <button
                  type="button"
                  onClick={() => setFontBold((b) => !b)}
                  className={`h-9 w-10 rounded-lg border flex items-center justify-center ${
                    fontBold ? 'bg-primary text-primary-foreground border-primary' : 'hover:bg-accent'
                  }`}
                  title="Negrita"
                >
                  <Bold className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={() => setFontItalic((i) => !i)}
                  className={`h-9 w-10 rounded-lg border flex items-center justify-center ${
                    fontItalic ? 'bg-primary text-primary-foreground border-primary' : 'hover:bg-accent'
                  }`}
                  title="Cursiva"
                >
                  <Italic className="w-4 h-4" />
                </button>
              </div>

              <label className="block space-y-1">
                <div className="flex justify-between text-[11px]">
                  <span className="text-muted-foreground">Grosor de trazo</span>
                  <span className="font-semibold tabular-nums">{strokeWidth}px</span>
                </div>
                <input
                  type="range"
                  min={1}
                  max={20}
                  value={strokeWidth}
                  onChange={(e) => setStrokeWidth(Number(e.target.value))}
                  className="w-full accent-primary"
                />
              </label>

              <label className="block space-y-1.5">
                <div className="flex items-center justify-between gap-4 text-[11px] pr-1">
                  <span className="text-muted-foreground">Opacidad</span>
                  <span className="font-semibold tabular-nums min-w-[3.25rem] text-right">
                    {Math.round(opacity * 100)}%
                  </span>
                </div>
                <div className="px-0.5 py-1">
                  <input
                    type="range"
                    min={0.1}
                    max={1}
                    step={0.1}
                    value={opacity}
                    onChange={(e) => setOpacity(Number(e.target.value))}
                    className="w-full accent-primary"
                  />
                </div>
              </label>

              {acroFields.length > 0 && (
                <label className="flex items-center gap-2 p-2.5 rounded-xl border bg-muted/40 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={flattenForm}
                    onChange={(e) => {
                      setFlattenForm(e.target.checked);
                      setIsDirty(true);
                    }}
                    className="rounded border"
                  />
                  <span className="font-medium">Aplanar campos AcroForm al guardar</span>
                </label>
              )}
            </aside>
          </>
        )}
      </div>

      {/* Sub-Modals */}
      <SignaturePadModal
        open={signatureOpen}
        onOpenChange={setSignatureOpen}
        onInsertSignature={(dataUrl) => void insertImageDataUrl(dataUrl, 180)}
      />

      <CloudNodePickerModal
        open={cloudImgOpen}
        onOpenChange={setCloudImgOpen}
        title="Insertar imagen desde NexDrive"
        acceptMimePrefix="image/"
        acceptExtensions={['.png', '.jpg', '.jpeg', '.webp', '.svg']}
        initialSpaceId={node.space_id}
        onSelect={handleInsertCloudImage}
      />

      <CloudNodePickerModal
        open={cloudMergeOpen}
        onOpenChange={setCloudMergeOpen}
        title="Añadir otro PDF desde mi nube"
        acceptMimePrefix="application/pdf"
        acceptExtensions={['.pdf']}
        initialSpaceId={node.space_id}
        onSelect={handleMergeCloudPdf}
      />

      <PdfToolsModal
        node={node}
        open={toolsModalOpen}
        onOpenChange={setToolsModalOpen}
        canEdit={canEdit}
      />

      {/* Extract Pages Modal */}
      <Dialog
        open={extractOpen}
        onOpenChange={setExtractOpen}
        title="Extraer páginas a un nuevo PDF"
        description="Se creará un nuevo PDF en tu nube con las páginas indicadas."
        maxWidthClass="w-full max-w-[calc(100vw-1rem)] sm:max-w-sm max-h-[90dvh] overflow-y-auto"
      >
        <form onSubmit={handleExtractPages} className="space-y-4 text-xs">
          <div className="space-y-1">
            <label className="font-medium">Rango de páginas (ej: 1, 3-5)</label>
            <input
              type="text"
              required
              value={extractRange}
              onChange={(e) => setExtractRange(e.target.value)}
              className="w-full rounded-xl border bg-background px-3 py-2"
            />
          </div>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setExtractOpen(false)}
              className="px-4 py-2 rounded-xl border font-medium hover:bg-accent"
            >
              Cancelar
            </button>
            <button
              type="submit"
              disabled={extracting}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-primary text-primary-foreground font-semibold"
            >
              {extracting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              Extraer
            </button>
          </div>
        </form>
      </Dialog>

      {/* Save As Copy Modal */}
      <Dialog
        open={saveCopyOpen}
        onOpenChange={setSaveCopyOpen}
        title="Guardar como copia"
        maxWidthClass="w-full max-w-[calc(100vw-1rem)] sm:max-w-md max-h-[90dvh] overflow-y-auto"
      >
        <div className="space-y-4 text-xs">
          <div className="space-y-1">
            <label className="font-medium">Nombre del archivo PDF</label>
            <input
              type="text"
              value={copyName}
              onChange={(e) => setCopyName(e.target.value)}
              className="w-full rounded-xl border bg-background px-3 py-2"
            />
          </div>
          <button
            type="button"
            onClick={() => setCopyDestOpen(true)}
            className="w-full flex items-center justify-between px-3 py-2 rounded-xl border bg-muted/30 hover:bg-accent"
          >
            <span>Carpeta de destino</span>
            <span className="text-primary font-medium">
              {copyParentId ? 'Carpeta seleccionada' : 'Raíz / Actual'} (Cambiar)
            </span>
          </button>
          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={() => setSaveCopyOpen(false)}
              className="px-4 py-2 rounded-xl border font-medium hover:bg-accent"
            >
              Cancelar
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleSave('copy', copySpaceId, copyParentId, copyName)}
              className="inline-flex items-center justify-center gap-1.5 px-5 py-2 rounded-xl bg-primary text-primary-foreground font-semibold whitespace-nowrap shrink-0"
            >
              {saving && <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />}
              Guardar copia
            </button>
          </div>
        </div>
      </Dialog>

      <DestinationModal
        open={copyDestOpen}
        onOpenChange={setCopyDestOpen}
        mode="copy"
        excludedNodeIds={[]}
        initialSpaceId={copySpaceId}
        onConfirm={async (spId, parentId) => {
          setCopySpaceId(spId);
          setCopyParentId(parentId);
        }}
      />
    </div>
  );
};
