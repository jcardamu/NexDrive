import React, { Suspense, useEffect, useRef, useState } from 'react';
import type * as PdfjsTypes from 'pdfjs-dist';
import {
  ChevronLeft,
  ChevronRight,
  Download,
  Eye,
  EyeOff,
  FilePenLine,
  Loader2,
  Lock,
  Search,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { refreshAccessToken } from '@/api/client';
import { getAccessToken, isNativeApp } from '@/lib/platform';
import { useAuthStore } from '@/stores/authStore';
import type { FilePlugin, PluginViewerProps } from '../types';

type PdfjsModule = typeof PdfjsTypes;

let pdfjsLoadPromise: Promise<PdfjsModule> | null = null;

function loadPdfjs(): Promise<PdfjsModule> {
  if (!pdfjsLoadPromise) {
    pdfjsLoadPromise = Promise.all([
      import('pdfjs-dist'),
      import('pdfjs-dist/build/pdf.worker.min.mjs?url'),
    ]).then(([pdfjsLib, workerMod]) => {
      pdfjsLib.GlobalWorkerOptions.workerSrc = workerMod.default;
      return pdfjsLib;
    });
  }
  return pdfjsLoadPromise;
}

function isPdfPasswordError(err: unknown): { isPassword: boolean; incorrect: boolean } {
  if (!err || typeof err !== 'object') {
    return { isPassword: false, incorrect: false };
  }
  const rec = err as { name?: unknown; code?: unknown; message?: unknown };
  const name = typeof rec.name === 'string' ? rec.name : '';
  const code = typeof rec.code === 'number' ? rec.code : undefined;
  const msg = typeof rec.message === 'string' ? rec.message.toLowerCase() : '';
  if (name === 'PasswordException' || msg.includes('password')) {
    return {
      isPassword: true,
      incorrect: code === 2 || msg.includes('incorrect'),
    };
  }
  return { isPassword: false, incorrect: false };
}

function isHttp401Error(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as { status?: unknown; message?: unknown };
  if (rec.status === 401) return true;
  if (typeof rec.message === 'string' && rec.message.includes('401')) return true;
  return false;
}

const PdfViewerComponent: React.FC<PluginViewerProps> = ({
  node,
  inlineUrl,
  ctx,
  canEdit,
  onOpenEditor,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const autoFitAppliedRef = useRef(false);
  const [pdfDoc, setPdfDoc] = useState<PdfjsTypes.PDFDocumentProxy | null>(null);
  const [numPages, setNumPages] = useState(0);
  const [pageNumber, setPageNumber] = useState(1);
  const [scale, setScale] = useState(1.25);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [needsPassword, setNeedsPassword] = useState(false);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [passwordInput, setPasswordInput] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [submittedPassword, setSubmittedPassword] = useState<string | undefined>(undefined);
  const [unlockSeq, setUnlockSeq] = useState(0);

  const [searchQuery, setSearchQuery] = useState('');
  const [mobileSearchOpen, setMobileSearchOpen] = useState(false);
  const [searching, setSearching] = useState(false);
  const [searchMatches, setSearchMatches] = useState<number[]>([]);
  const [activeMatchIdx, setActiveMatchIdx] = useState(0);

  useEffect(() => {
    autoFitAppliedRef.current = false;
    setPasswordInput('');
    setShowPassword(false);
    setSubmittedPassword(undefined);
    setUnlockSeq(0);
    setNeedsPassword(false);
    setPasswordError(null);
    setMobileSearchOpen(false);
  }, [inlineUrl]);

  useEffect(() => {
    let cancelled = false;
    let loadedDoc: PdfjsTypes.PDFDocumentProxy | null = null;
    let activeTask: PdfjsTypes.PDFDocumentLoadingTask | null = null;
    setLoading(true);
    setError(null);
    setPdfDoc(null);
    setPageNumber(1);
    setSearchMatches([]);

    const loadWithAuth = async (pdfjsLib: PdfjsModule, hasRetried: boolean): Promise<void> => {
      if (cancelled) return;
      const native = isNativeApp();
      const token = native
        ? useAuthStore.getState().accessToken || (await getAccessToken())
        : null;
      if (cancelled) return;

      const task = pdfjsLib.getDocument({
        url: inlineUrl,
        withCredentials: !native,
        ...(native && token ? { httpHeaders: { Authorization: `Bearer ${token}` } } : {}),
        ...(submittedPassword !== undefined ? { password: submittedPassword } : {}),
      });
      activeTask = task;

      try {
        const doc = await task.promise;
        if (cancelled) {
          void doc.destroy();
          return;
        }
        loadedDoc = doc;
        setNeedsPassword(false);
        setPasswordError(null);
        setPdfDoc(doc);
        setNumPages(doc.numPages);
        setLoading(false);
      } catch (err) {
        if (cancelled) return;
        if (native && !hasRetried && isHttp401Error(err)) {
          const refreshed = await refreshAccessToken();
          if (cancelled) return;
          if (refreshed) {
            await loadWithAuth(pdfjsLib, true);
            return;
          }
        }
        const pwInfo = isPdfPasswordError(err);
        if (pwInfo.isPassword) {
          setNeedsPassword(true);
          setPasswordError(
            pwInfo.incorrect ? 'Contraseña incorrecta, inténtalo de nuevo.' : null
          );
          setError(null);
          setLoading(false);
          return;
        }
        setNeedsPassword(false);
        setError(err instanceof Error ? err.message : 'No se pudo cargar el PDF');
        setLoading(false);
      }
    };

    loadPdfjs()
      .then((pdfjsLib) => loadWithAuth(pdfjsLib, false))
      .catch((err) => {
        if (cancelled) return;
        setNeedsPassword(false);
        setError(err instanceof Error ? err.message : 'No se pudo inicializar el visor PDF');
        setLoading(false);
      });

    return () => {
      cancelled = true;
      if (loadedDoc) {
        void loadedDoc.destroy();
      } else if (activeTask) {
        void activeTask.destroy();
      }
    };
  }, [inlineUrl, submittedPassword, unlockSeq]);

  const handlePasswordSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!passwordInput) {
      setPasswordError('Introduce la contraseña del documento.');
      return;
    }
    setPasswordError(null);
    setSubmittedPassword(passwordInput);
    setUnlockSeq((s) => s + 1);
  };

  useEffect(() => {
    if (!pdfDoc || autoFitAppliedRef.current) return;
    if (typeof window === 'undefined' || window.innerWidth >= 768) {
      autoFitAppliedRef.current = true;
      return;
    }
    let cancelled = false;
    pdfDoc
      .getPage(1)
      .then((page) => {
        if (cancelled) return;
        const viewport = page.getViewport({ scale: 1 });
        const containerW = containerRef.current?.clientWidth || window.innerWidth;
        const availableW = Math.max(240, containerW - 16);
        const fit = Math.min(2.5, Math.max(0.4, +(availableW / Math.max(1, viewport.width)).toFixed(2)));
        autoFitAppliedRef.current = true;
        setScale(fit);
      })
      .catch(() => {
        autoFitAppliedRef.current = true;
      });
    return () => {
      cancelled = true;
    };
  }, [pdfDoc]);

  useEffect(() => {
    if (mobileSearchOpen) {
      searchInputRef.current?.focus();
    }
  }, [mobileSearchOpen]);

  useEffect(() => {
    if (!pdfDoc || !canvasRef.current) return;
    let cancelled = false;
    let renderTask: PdfjsTypes.RenderTask | null = null;

    pdfDoc.getPage(pageNumber).then((page) => {
      if (cancelled || !canvasRef.current) return;
      const viewport = page.getViewport({ scale });
      const canvas = canvasRef.current;
      const context = canvas.getContext('2d');
      if (!context) return;

      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.floor(viewport.width * dpr);
      canvas.height = Math.floor(viewport.height * dpr);
      canvas.style.width = `${Math.floor(viewport.width)}px`;
      canvas.style.height = `${Math.floor(viewport.height)}px`;
      context.setTransform(dpr, 0, 0, dpr, 0, 0);

      renderTask = page.render({
        canvasContext: context,
        viewport,
      });
      renderTask.promise.catch(() => {
        // Render cancelled when navigating rapidly
      });
    });

    return () => {
      cancelled = true;
      if (renderTask) {
        renderTask.cancel();
      }
    };
  }, [pdfDoc, pageNumber, scale]);

  const handleSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pdfDoc || !searchQuery.trim()) {
      setSearchMatches([]);
      return;
    }
    setSearching(true);
    const q = searchQuery.trim().toLowerCase();
    const matches: number[] = [];
    try {
      for (let i = 1; i <= pdfDoc.numPages; i++) {
        const page = await pdfDoc.getPage(i);
        const content = await page.getTextContent();
        const text = content.items
          .map((item) => ('str' in item ? item.str : ''))
          .join(' ')
          .toLowerCase();
        if (text.includes(q)) {
          matches.push(i);
        }
      }
      setSearchMatches(matches);
      setActiveMatchIdx(0);
      if (matches.length > 0) {
        setPageNumber(matches[0]);
      } else {
        ctx.toast('No se encontraron coincidencias en el PDF', 'info');
      }
    } finally {
      setSearching(false);
    }
  };

  const jumpMatch = (dir: 1 | -1) => {
    if (searchMatches.length === 0) return;
    const nextIdx = (activeMatchIdx + dir + searchMatches.length) % searchMatches.length;
    setActiveMatchIdx(nextIdx);
    setPageNumber(searchMatches[nextIdx]);
  };

  return (
    <div className="flex flex-col h-full w-full">
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5 px-2 sm:px-4 py-1.5 sm:py-2 border-b bg-card/80 backdrop-blur-sm">
        <div className="flex items-center justify-between sm:justify-start w-full sm:w-auto gap-1 sm:gap-1.5">
          <div className="flex items-center gap-0.5 sm:gap-1.5 shrink-0">
            <button
              type="button"
              disabled={pageNumber <= 1}
              onClick={() => setPageNumber((p) => Math.max(1, p - 1))}
              className="p-1.5 rounded-md hover:bg-accent disabled:opacity-40 shrink-0"
              title="Página anterior"
            >
              <ChevronLeft className="w-4 h-4" />
            </button>
            <span className="text-xs font-medium tabular-nums px-0.5 sm:px-1 whitespace-nowrap">
              Página{' '}
              <input
                type="number"
                min={1}
                max={Math.max(1, numPages)}
                value={pageNumber}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  if (v >= 1 && v <= numPages) setPageNumber(v);
                }}
                className="w-10 sm:w-12 text-center rounded border bg-background px-1 py-0.5 text-xs"
              />{' '}
              / {numPages || '—'}
            </span>
            <button
              type="button"
              disabled={pageNumber >= numPages}
              onClick={() => setPageNumber((p) => Math.min(numPages, p + 1))}
              className="p-1.5 rounded-md hover:bg-accent disabled:opacity-40 shrink-0"
              title="Página siguiente"
            >
              <ChevronRight className="w-4 h-4" />
            </button>
          </div>

          <div className="hidden sm:block w-px h-5 bg-border mx-1" />

          <div className="flex items-center gap-0.5 sm:gap-1 shrink-0">
            <button
              type="button"
              onClick={() => setScale((s) => Math.max(0.4, +(s - 0.15).toFixed(2)))}
              className="p-1.5 rounded-md hover:bg-accent shrink-0"
              title="Alejar"
            >
              <ZoomOut className="w-4 h-4" />
            </button>
            <span className="text-xs font-medium min-w-[40px] sm:min-w-[46px] text-center tabular-nums">
              {Math.round(scale * 100)}%
            </span>
            <button
              type="button"
              onClick={() => setScale((s) => Math.min(3, +(s + 0.15).toFixed(2)))}
              className="p-1.5 rounded-md hover:bg-accent shrink-0"
              title="Acercar"
            >
              <ZoomIn className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="flex items-center justify-between sm:justify-end w-full sm:w-auto gap-1.5 sm:gap-2">
          <button
            type="button"
            onClick={() => setMobileSearchOpen((v) => !v)}
            className={`sm:hidden p-1.5 rounded-md border text-xs shrink-0 min-h-[34px] min-w-[34px] flex items-center justify-center ${
              mobileSearchOpen ? 'bg-primary text-primary-foreground border-primary' : 'hover:bg-accent'
            }`}
            title="Buscar texto en PDF"
            aria-label="Buscar texto en PDF"
          >
            <Search className="w-4 h-4" />
          </button>

          <form
            onSubmit={handleSearch}
            className="hidden sm:flex items-center gap-1"
          >
            <div className="relative">
              <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Buscar texto en PDF..."
                className="pl-8 pr-2.5 py-1 text-xs rounded-md border bg-background w-44 focus:outline-none focus:ring-1 focus:ring-primary"
              />
            </div>
            <button
              type="submit"
              disabled={searching || !pdfDoc}
              className="px-2.5 py-1 rounded-md bg-secondary text-secondary-foreground text-xs font-medium hover:bg-accent"
            >
              {searching ? '...' : 'Buscar'}
            </button>
            {searchMatches.length > 0 && (
              <div className="flex items-center gap-1 text-xs text-muted-foreground">
                <span>
                  {activeMatchIdx + 1}/{searchMatches.length} págs
                </span>
                <button
                  type="button"
                  onClick={() => jumpMatch(-1)}
                  className="p-1 rounded hover:bg-accent"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => jumpMatch(1)}
                  className="p-1 rounded hover:bg-accent"
                >
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </div>
            )}
          </form>

          <div className="flex items-center gap-1.5 ml-auto sm:ml-0 shrink-0">
            {canEdit && onOpenEditor && (
              <button
                type="button"
                onClick={onOpenEditor}
                className="px-2.5 py-1.5 sm:py-1 rounded-md bg-primary text-primary-foreground text-xs font-medium flex items-center gap-1.5 hover:opacity-95 whitespace-nowrap shrink-0 min-h-[34px] sm:min-h-0"
                title="Abrir PDF Studio"
              >
                <FilePenLine className="w-3.5 h-3.5 shrink-0" />
                Editar
              </button>
            )}
            <button
              type="button"
              onClick={() => ctx.downloadFile(node)}
              className="px-2.5 py-1.5 sm:py-1 rounded-md border sm:border-transparent hover:bg-accent text-xs font-medium flex items-center gap-1.5 whitespace-nowrap shrink-0 min-h-[34px] sm:min-h-0"
            >
              <Download className="w-3.5 h-3.5 shrink-0" />
              Descargar
            </button>
          </div>
        </div>

        {mobileSearchOpen && (
          <form onSubmit={handleSearch} className="flex sm:hidden items-center gap-1.5 w-full pt-1 border-t border-border/60">
            <div className="relative flex-1 min-w-0">
              <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground" />
              <input
                ref={searchInputRef}
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Buscar texto en PDF..."
                className="pl-8 pr-2.5 py-1.5 text-xs rounded-md border bg-background w-full focus:outline-none focus:ring-1 focus:ring-primary"
              />
            </div>
            <button
              type="submit"
              disabled={searching || !pdfDoc}
              className="px-3 py-1.5 rounded-md bg-secondary text-secondary-foreground text-xs font-medium hover:bg-accent shrink-0"
            >
              {searching ? '...' : 'Buscar'}
            </button>
            {searchMatches.length > 0 && (
              <div className="flex items-center gap-0.5 text-xs text-muted-foreground shrink-0">
                <span className="tabular-nums">
                  {activeMatchIdx + 1}/{searchMatches.length}
                </span>
                <button
                  type="button"
                  onClick={() => jumpMatch(-1)}
                  className="p-1 rounded hover:bg-accent"
                  aria-label="Coincidencia anterior"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => jumpMatch(1)}
                  className="p-1 rounded hover:bg-accent"
                  aria-label="Coincidencia siguiente"
                >
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </div>
            )}
          </form>
        )}
      </div>

      <div
        ref={containerRef}
        className="flex-1 overflow-auto flex justify-center items-start p-2 sm:p-6 bg-black/10 dark:bg-black/35"
      >
        {loading && (
          <div className="flex items-center gap-2 text-sm text-muted-foreground my-auto">
            <Loader2 className="w-5 h-5 animate-spin" />
            Cargando documento PDF...
          </div>
        )}
        {!loading && needsPassword && (
          <form
            onSubmit={handlePasswordSubmit}
            className="my-auto w-full max-w-sm rounded-xl border bg-card p-6 shadow-lg space-y-4 text-center"
          >
            <div className="mx-auto w-11 h-11 rounded-full bg-primary/10 text-primary flex items-center justify-center">
              <Lock className="w-5 h-5" />
            </div>
            <div className="space-y-1">
              <h3 className="text-sm font-semibold">Documento protegido con contraseña</h3>
              <p className="text-xs text-muted-foreground">
                Este documento PDF está protegido con contraseña. Introdúcela para visualizarlo.
              </p>
            </div>
            <div className="relative">
              <input
                type={showPassword ? 'text' : 'password'}
                name="pdf_viewer_unlock_pw"
                autoComplete="off"
                data-1p-ignore="true"
                data-lpignore="true"
                value={passwordInput}
                onChange={(e) => setPasswordInput(e.target.value)}
                placeholder="Contraseña del PDF"
                autoFocus
                className="w-full rounded-lg border bg-background px-3 py-2 pr-9 text-sm focus:outline-none focus:ring-2 focus:ring-primary"
              />
              <button
                type="button"
                onClick={() => setShowPassword((v) => !v)}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                title={showPassword ? 'Ocultar contraseña' : 'Mostrar contraseña'}
              >
                {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
            {passwordError && (
              <p className="text-xs text-destructive">{passwordError}</p>
            )}
            <div className="flex items-center justify-center gap-2">
              <button
                type="submit"
                className="px-4 py-2 rounded-lg bg-primary text-primary-foreground text-sm font-medium hover:opacity-95"
              >
                Abrir PDF
              </button>
              <button
                type="button"
                onClick={() => ctx.downloadFile(node)}
                className="px-4 py-2 rounded-lg border hover:bg-accent text-sm font-medium"
              >
                Descargar PDF
              </button>
            </div>
          </form>
        )}
        {!loading && !needsPassword && error && (
          <div className="text-center my-auto space-y-3">
            <p className="text-sm text-destructive">{error}</p>
            <button
              type="button"
              onClick={() => ctx.downloadFile(node)}
              className="px-4 py-2 rounded-lg bg-primary text-primary-foreground text-sm font-medium"
            >
              Descargar PDF
            </button>
          </div>
        )}
        {!loading && !needsPassword && !error && (
          <canvas
            ref={canvasRef}
            className="shadow-xl rounded bg-white"
          />
        )}
      </div>
    </div>
  );
};

const LazyPdfViewer = React.lazy(() =>
  loadPdfjs().then(() => ({ default: PdfViewerComponent }))
);

const PdfViewerWrapper: React.FC<PluginViewerProps> = (props) => (
  <Suspense
    fallback={
      <div className="flex h-full w-full items-center justify-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="w-5 h-5 animate-spin text-primary" />
        <span>Cargando visor de PDF...</span>
      </div>
    }
  >
    <LazyPdfViewer {...props} />
  </Suspense>
);

export const pdfViewerPlugin: FilePlugin = {
  id: 'pdf-viewer',
  name: 'Visor de PDF',
  version: '1.0.0',
  icon: 'FileText',
  kind: 'viewer',
  mimeTypes: ['application/pdf'],
  mimePatterns: ['application/pdf'],
  extensions: ['.pdf'],
  priority: 80,
  Viewer: PdfViewerWrapper,
  component: PdfViewerWrapper,
};
