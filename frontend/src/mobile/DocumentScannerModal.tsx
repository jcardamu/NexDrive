import React, { useRef, useState } from 'react';
import {
  Camera,
  ChevronLeft,
  ChevronRight,
  Contrast,
  Crop,
  FileCheck2,
  ImagePlus,
  Loader2,
  RotateCw,
  ScanLine,
  Trash2,
  X,
} from 'lucide-react';
import { PDFDocument } from 'pdf-lib';
import { toast } from 'sonner';
import { isNativeApp } from '@/lib/platform';
import { uploadBlobChunked } from './mobileApi';
import { captureNativePhoto } from './nativeAdapter';
import type { ScannedPage } from './types';

interface DocumentScannerModalProps {
  open: boolean;
  spaceId?: string | null;
  parentId?: string | null;
  onClose: () => void;
  onUploaded?: (nodeId: string, filename: string) => void;
}

const A4_WIDTH_PT = 595.28;
const A4_HEIGHT_PT = 841.89;

async function renderPageToJpegBytes(
  page: ScannedPage,
  bwFilter: boolean
): Promise<{ bytes: Uint8Array; w: number; h: number }> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const marginRatio = Math.max(0, Math.min(20, page.cropMarginPercent)) / 100;
      const sx = img.naturalWidth * marginRatio;
      const sy = img.naturalHeight * marginRatio;
      const sw = img.naturalWidth * (1 - marginRatio * 2);
      const sh = img.naturalHeight * (1 - marginRatio * 2);

      const rotated = page.rotation === 90 || page.rotation === 270;
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(rotated ? sh : sw));
      canvas.height = Math.max(1, Math.round(rotated ? sw : sh));

      const ctx = canvas.getContext('2d');
      if (!ctx) {
        reject(new Error('No se pudo inicializar el lienzo de escaneo.'));
        return;
      }

      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.save();
      if (bwFilter) {
        ctx.filter = 'grayscale(100%) contrast(165%) brightness(108%)';
      }
      ctx.translate(canvas.width / 2, canvas.height / 2);
      ctx.rotate((page.rotation * Math.PI) / 180);
      ctx.drawImage(img, sx, sy, sw, sh, -sw / 2, -sh / 2, sw, sh);
      ctx.restore();

      canvas.toBlob(
        async (blob) => {
          if (!blob) {
            reject(new Error('Error al generar la imagen JPEG de la página.'));
            return;
          }
          const buf = await blob.arrayBuffer();
          resolve({ bytes: new Uint8Array(buf), w: canvas.width, h: canvas.height });
        },
        'image/jpeg',
        0.86
      );
    };
    img.onerror = () => reject(new Error('No se pudo decodificar la página escaneada.'));
    img.src = page.dataUrl;
  });
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('No se pudo leer la imagen seleccionada.'));
    reader.readAsDataURL(file);
  });
}

export const DocumentScannerModal: React.FC<DocumentScannerModalProps> = ({
  open,
  spaceId,
  parentId = null,
  onClose,
  onUploaded,
}) => {
  const [pages, setPages] = useState<ScannedPage[]>([]);
  const [activeIndex, setActiveIndex] = useState(0);
  const [docName, setDocName] = useState(() => {
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
    return `Escaneo_${stamp}`;
  });
  const [building, setBuilding] = useState(false);
  const [progress, setProgress] = useState(0);
  const [bwFilter, setBwFilter] = useState(true);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const galleryInputRef = useRef<HTMLInputElement | null>(null);

  if (!open) return null;

  const activePage = pages[activeIndex] ?? null;

  const addDataUrlPage = (dataUrl: string, format = 'jpeg') => {
    const page: ScannedPage = {
      id: `pg-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      dataUrl,
      rotation: 0,
      cropMarginPercent: 0,
      mimeType: format.toLowerCase().includes('png') ? 'image/png' : 'image/jpeg',
    };
    setPages((prev) => {
      const next = [...prev, page];
      setActiveIndex(next.length - 1);
      return next;
    });
  };

  const handleCaptureCamera = async () => {
    try {
      if (isNativeApp()) {
        const photo = await captureNativePhoto('CAMERA');
        if (photo) {
          addDataUrlPage(photo.dataUrl, photo.format);
          return;
        }
      }
      fileInputRef.current?.click();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudo capturar la imagen.');
    }
  };

  const handleImportGallery = async () => {
    try {
      if (isNativeApp()) {
        const photo = await captureNativePhoto('PHOTOS');
        if (photo) {
          addDataUrlPage(photo.dataUrl, photo.format);
          return;
        }
      }
      galleryInputRef.current?.click();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudo abrir la galería.');
    }
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    for (const f of files) {
      try {
        const dataUrl = await readFileAsDataUrl(f);
        addDataUrlPage(dataUrl, f.type);
      } catch {
        toast.error(`No se pudo cargar ${f.name}`);
      }
    }
  };

  const rotateActive = () => {
    if (!activePage) return;
    setPages((prev) =>
      prev.map((p, idx) =>
        idx === activeIndex
          ? { ...p, rotation: (((p.rotation + 90) % 360) as 0 | 90 | 180 | 270) }
          : p
      )
    );
  };

  const cycleCropActive = () => {
    if (!activePage) return;
    setPages((prev) =>
      prev.map((p, idx) => {
        if (idx !== activeIndex) return p;
        const nextCrop = p.cropMarginPercent >= 12 ? 0 : p.cropMarginPercent + 4;
        return { ...p, cropMarginPercent: nextCrop };
      })
    );
  };

  const deleteActive = () => {
    if (!activePage) return;
    setPages((prev) => {
      const next = prev.filter((_, idx) => idx !== activeIndex);
      setActiveIndex(Math.max(0, Math.min(activeIndex, next.length - 1)));
      return next;
    });
  };

  const moveActive = (delta: -1 | 1) => {
    const target = activeIndex + delta;
    if (target < 0 || target >= pages.length) return;
    setPages((prev) => {
      const next = [...prev];
      const [item] = next.splice(activeIndex, 1);
      next.splice(target, 0, item);
      return next;
    });
    setActiveIndex(target);
  };

  const handleBuildAndUpload = async () => {
    if (pages.length === 0) return;
    if (!spaceId) {
      toast.error('No hay un espacio de destino seleccionado.');
      return;
    }

    setBuilding(true);
    setProgress(5);
    try {
      const pdfDoc = await PDFDocument.create();
      pdfDoc.setTitle(docName.trim() || 'Documento escaneado');
      pdfDoc.setCreator('NexDrive Mobile Scanner');

      for (let i = 0; i < pages.length; i += 1) {
        const rendered = await renderPageToJpegBytes(pages[i], bwFilter);
        const embedded = await pdfDoc.embedJpg(rendered.bytes);
        const landscape = rendered.w > rendered.h;
        const pageW = landscape ? A4_HEIGHT_PT : A4_WIDTH_PT;
        const pageH = landscape ? A4_WIDTH_PT : A4_HEIGHT_PT;
        const margin = 16;
        const scale = Math.min(
          (pageW - margin * 2) / rendered.w,
          (pageH - margin * 2) / rendered.h
        );
        const drawW = rendered.w * scale;
        const drawH = rendered.h * scale;

        const pdfPage = pdfDoc.addPage([pageW, pageH]);
        pdfPage.drawImage(embedded, {
          x: (pageW - drawW) / 2,
          y: (pageH - drawH) / 2,
          width: drawW,
          height: drawH,
        });
        setProgress(10 + Math.round(((i + 1) / pages.length) * 40));
      }

      const pdfBytes = await pdfDoc.save();
      const safeBase = (docName.trim() || 'Escaneo').replace(/[^a-zA-Z0-9._-]+/g, '_');
      const filename = safeBase.toLowerCase().endsWith('.pdf') ? safeBase : `${safeBase}.pdf`;
      const pdfCopy = new Uint8Array(pdfBytes.byteLength);
      pdfCopy.set(pdfBytes);
      const blob = new Blob([pdfCopy.buffer], { type: 'application/pdf' });

      const uploaded = await uploadBlobChunked({
        spaceId,
        parentId,
        filename,
        mimeType: 'application/pdf',
        blob,
        onProgress: (pct) => setProgress(50 + Math.round(pct * 0.5)),
      });

      toast.success(`PDF "${uploaded.name}" subido (${pages.length} págs.)`);
      onUploaded?.(uploaded.id, uploaded.name);
      setPages([]);
      onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error al generar o subir el PDF.');
    } finally {
      setBuilding(false);
      setProgress(0);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-background text-foreground flex flex-col">
      {/* Hidden fallback inputs for camera / desktop file selection */}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        multiple
        className="hidden"
        onChange={(e) => void handleFileChange(e)}
      />
      <input
        ref={galleryInputRef}
        type="file"
        accept="image/*"
        multiple
        className="hidden"
        onChange={(e) => void handleFileChange(e)}
      />

      {/* Top Header */}
      <header
        className="flex items-center justify-between px-4 py-3 border-b bg-card"
        style={{ paddingTop: 'max(0.75rem, env(safe-area-inset-top))' }}
      >
        <div className="flex items-center gap-2">
          <ScanLine className="w-5 h-5 text-primary" />
          <h2 className="text-base font-semibold">Escáner → PDF</h2>
          {pages.length > 0 && (
            <span className="text-xs px-2 py-0.5 rounded-full bg-primary/15 text-primary font-medium">
              {pages.length} {pages.length === 1 ? 'pág.' : 'págs.'}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={onClose}
          disabled={building}
          aria-label="Cerrar escáner"
          className="p-2 rounded-full hover:bg-accent text-muted-foreground"
        >
          <X className="w-5 h-5" />
        </button>
      </header>

      {/* Main Preview Area */}
      <div className="flex-1 overflow-y-auto p-4 flex flex-col items-center justify-center bg-muted/30">
        {!activePage ? (
          <div className="text-center space-y-4 max-w-xs">
            <div className="w-20 h-20 rounded-3xl bg-primary/15 text-primary flex items-center justify-center mx-auto">
              <Camera className="w-10 h-10" />
            </div>
            <div>
              <h3 className="text-base font-semibold">Digitaliza documentos en PDF</h3>
              <p className="text-xs text-muted-foreground mt-1">
                Captura una o varias páginas, recorta o gira cada hoja y súbelas como un único PDF
                multipágina a NexDrive.
              </p>
            </div>
            <div className="flex flex-col gap-2 pt-2">
              <button
                type="button"
                onClick={() => void handleCaptureCamera()}
                className="min-h-[46px] px-5 rounded-xl bg-primary text-primary-foreground font-semibold text-sm flex items-center justify-center gap-2"
              >
                <Camera className="w-4 h-4" />
                Hacer foto
              </button>
              <button
                type="button"
                onClick={() => void handleImportGallery()}
                className="min-h-[46px] px-5 rounded-xl border bg-card hover:bg-accent font-medium text-sm flex items-center justify-center gap-2"
              >
                <ImagePlus className="w-4 h-4" />
                Elegir de la galería
              </button>
            </div>
          </div>
        ) : (
          <div className="w-full max-w-md space-y-3">
            <div className="relative aspect-[3/4] rounded-2xl border bg-white dark:bg-slate-900 overflow-hidden flex items-center justify-center shadow-sm">
              <img
                src={activePage.dataUrl}
                alt={`Página ${activeIndex + 1}`}
                className="max-h-full max-w-full object-contain transition-transform duration-200"
                style={{
                  transform: `rotate(${activePage.rotation}deg) scale(${
                    1 + activePage.cropMarginPercent * 0.015
                  })`,
                  filter: bwFilter ? 'grayscale(100%) contrast(165%) brightness(108%)' : 'none',
                }}
              />
              <span className="absolute top-2.5 left-2.5 px-2.5 py-1 rounded-full bg-black/65 text-white text-xs font-medium">
                Página {activeIndex + 1} / {pages.length}
              </span>
              {activePage.cropMarginPercent > 0 && (
                <span className="absolute top-2.5 right-2.5 px-2 py-1 rounded-full bg-primary/90 text-primary-foreground text-[10px] font-semibold">
                  Recorte {activePage.cropMarginPercent}%
                </span>
              )}
            </div>

            {/* Page Toolbar */}
            <div className="flex items-center justify-between gap-2 bg-card border rounded-xl p-2">
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => moveActive(-1)}
                  disabled={activeIndex === 0}
                  aria-label="Mover atrás"
                  className="p-2 rounded-lg hover:bg-accent disabled:opacity-30"
                >
                  <ChevronLeft className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={() => moveActive(1)}
                  disabled={activeIndex === pages.length - 1}
                  aria-label="Mover adelante"
                  className="p-2 rounded-lg hover:bg-accent disabled:opacity-30"
                >
                  <ChevronRight className="w-4 h-4" />
                </button>
              </div>
              <div className="flex items-center gap-1 flex-wrap justify-end">
                <button
                  type="button"
                  onClick={() => setBwFilter((v) => !v)}
                  className={`min-h-[38px] px-2.5 rounded-lg text-xs font-medium flex items-center gap-1.5 border transition-colors ${
                    bwFilter
                      ? 'bg-primary/15 border-primary text-primary'
                      : 'border-transparent hover:bg-accent'
                  }`}
                  title="Filtro blanco y negro de alto contraste"
                >
                  <Contrast className="w-4 h-4" /> B/N
                </button>
                <button
                  type="button"
                  onClick={rotateActive}
                  className="min-h-[38px] px-2.5 rounded-lg hover:bg-accent text-xs font-medium flex items-center gap-1.5"
                >
                  <RotateCw className="w-4 h-4" /> Girar
                </button>
                <button
                  type="button"
                  onClick={cycleCropActive}
                  className="min-h-[38px] px-2.5 rounded-lg hover:bg-accent text-xs font-medium flex items-center gap-1.5"
                >
                  <Crop className="w-4 h-4" /> Recortar
                </button>
                <button
                  type="button"
                  onClick={deleteActive}
                  aria-label="Eliminar página"
                  className="p-2 rounded-lg text-destructive hover:bg-destructive/10"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* Thumbnail strip */}
            <div className="flex items-center gap-2 overflow-x-auto pb-1">
              {pages.map((p, idx) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => setActiveIndex(idx)}
                  className={`relative w-14 h-18 aspect-[3/4] rounded-lg overflow-hidden border-2 shrink-0 ${
                    idx === activeIndex ? 'border-primary' : 'border-border'
                  }`}
                >
                  <img
                    src={p.dataUrl}
                    alt={`Miniatura ${idx + 1}`}
                    className="w-full h-full object-cover"
                    style={{ transform: `rotate(${p.rotation}deg)` }}
                  />
                </button>
              ))}
              <button
                type="button"
                onClick={() => void handleCaptureCamera()}
                className="w-14 aspect-[3/4] rounded-lg border-2 border-dashed border-primary/50 text-primary flex items-center justify-center shrink-0 hover:bg-primary/5"
                aria-label="Añadir página"
              >
                <Camera className="w-5 h-5" />
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Footer Save Bar */}
      {pages.length > 0 && (
        <footer
          className="border-t bg-card p-4 space-y-3"
          style={{ paddingBottom: 'max(1rem, env(safe-area-inset-bottom))' }}
        >
          <input
            type="text"
            value={docName}
            onChange={(e) => setDocName(e.target.value)}
            placeholder="Nombre del PDF"
            className="w-full min-h-[42px] px-3 rounded-xl border bg-background text-sm focus:outline-none focus:ring-2 focus:ring-primary/50"
          />

          {building && (
            <div className="h-1.5 w-full rounded-full bg-muted overflow-hidden">
              <div
                className="h-full bg-primary transition-all duration-150"
                style={{ width: `${Math.max(4, progress)}%` }}
              />
            </div>
          )}

          <button
            type="button"
            disabled={building}
            onClick={() => void handleBuildAndUpload()}
            className="w-full min-h-[48px] rounded-xl bg-primary text-primary-foreground font-semibold text-sm flex items-center justify-center gap-2 disabled:opacity-50"
          >
            {building ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                Creando y subiendo PDF ({progress}%)...
              </>
            ) : (
              <>
                <FileCheck2 className="w-4 h-4" />
                Guardar PDF ({pages.length} {pages.length === 1 ? 'página' : 'páginas'})
              </>
            )}
          </button>
        </footer>
      )}
    </div>
  );
};
