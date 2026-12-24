import React, { useEffect, useState } from 'react';
import {
  Download,
  Loader2,
  RotateCcw,
  RotateCw,
  SlidersHorizontal,
  ZoomIn,
  ZoomOut,
  Maximize2,
} from 'lucide-react';
import { getFileExtension } from '@/lib/format';
import { useAuthenticatedBlobUrl } from '@/lib/authenticatedMedia';
import type { FilePlugin, PluginViewerProps } from '../types';

const ImageViewerComponent: React.FC<PluginViewerProps> = ({
  node,
  inlineUrl,
  ctx,
  canEdit,
  onOpenEditor,
}) => {
  const [zoom, setZoom] = useState(1);
  const [rotation, setRotation] = useState(0);
  const [error, setError] = useState(false);

  const ext = getFileExtension(node.name);
  const isSvg =
    ext === '.svg' || node.mime_type.toLowerCase().includes('svg');
  const { src: resolvedSrc, loading: imageLoading, error: imageLoadError } =
    useAuthenticatedBlobUrl(isSvg ? null : inlineUrl);

  useEffect(() => {
    setError(false);
  }, [inlineUrl]);

  const handleReset = () => {
    setZoom(1);
    setRotation(0);
  };

  return (
    <div className="flex flex-col h-full w-full">
      <div className="flex items-center justify-start sm:justify-center gap-1 sm:gap-1.5 px-2 sm:px-4 py-1.5 sm:py-2 border-b bg-card/70 backdrop-blur-sm overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden touch-pan-x shrink-0">
        <button
          type="button"
          onClick={() => setZoom((z) => Math.max(0.25, +(z - 0.25).toFixed(2)))}
          className="p-2 rounded-md hover:bg-accent text-foreground transition-colors shrink-0 min-h-[36px] min-w-[36px] flex items-center justify-center"
          title="Alejar"
        >
          <ZoomOut className="w-4 h-4" />
        </button>
        <span className="text-xs font-medium min-w-[44px] sm:min-w-[52px] text-center tabular-nums shrink-0 whitespace-nowrap">
          {Math.round(zoom * 100)}%
        </span>
        <button
          type="button"
          onClick={() => setZoom((z) => Math.min(4, +(z + 0.25).toFixed(2)))}
          className="p-2 rounded-md hover:bg-accent text-foreground transition-colors shrink-0 min-h-[36px] min-w-[36px] flex items-center justify-center"
          title="Acercar"
        >
          <ZoomIn className="w-4 h-4" />
        </button>
        <div className="w-px h-5 bg-border mx-0.5 sm:mx-1 shrink-0" />
        <button
          type="button"
          onClick={() => setRotation((r) => (r - 90 + 360) % 360)}
          className="p-2 rounded-md hover:bg-accent text-foreground transition-colors shrink-0 min-h-[36px] min-w-[36px] flex items-center justify-center"
          title="Rotar izquierda"
        >
          <RotateCcw className="w-4 h-4" />
        </button>
        <button
          type="button"
          onClick={() => setRotation((r) => (r + 90) % 360)}
          className="p-2 rounded-md hover:bg-accent text-foreground transition-colors shrink-0 min-h-[36px] min-w-[36px] flex items-center justify-center"
          title="Rotar derecha"
        >
          <RotateCw className="w-4 h-4" />
        </button>
        <button
          type="button"
          onClick={handleReset}
          className="px-2 sm:px-2.5 py-1.5 rounded-md hover:bg-accent text-xs font-medium flex items-center gap-1.5 shrink-0 whitespace-nowrap min-h-[36px]"
          title="Restablecer vista"
          aria-label="Restablecer vista"
        >
          <Maximize2 className="w-3.5 h-3.5 shrink-0" />
          <span className="hidden sm:inline">Restablecer</span>
        </button>
        <div className="w-px h-5 bg-border mx-0.5 sm:mx-1 shrink-0" />
        {canEdit && onOpenEditor && (
          <button
            type="button"
            onClick={onOpenEditor}
            className="px-2.5 py-1.5 rounded-md bg-primary text-primary-foreground text-xs font-medium flex items-center gap-1.5 hover:opacity-95 shrink-0 whitespace-nowrap min-h-[36px]"
            title="Abrir estudio de imagen"
          >
            <SlidersHorizontal className="w-3.5 h-3.5 shrink-0" />
            Editar
          </button>
        )}
        <button
          type="button"
          onClick={() => ctx.downloadFile(node)}
          className="px-2.5 py-1.5 rounded-md hover:bg-accent text-xs font-medium flex items-center gap-1.5 shrink-0 whitespace-nowrap min-h-[36px]"
        >
          <Download className="w-3.5 h-3.5 shrink-0" />
          Descargar
        </button>
      </div>

      <div className="flex-1 overflow-auto flex items-center justify-center p-2 sm:p-6 bg-black/5 dark:bg-black/30">
        {isSvg ? (
          <div className="text-center space-y-3 max-w-sm">
            <p className="text-sm text-muted-foreground">
              Por seguridad, los archivos SVG deben abrirse en el visor aislado (Sandbox) o descargarse.
            </p>
            <button
              type="button"
              onClick={() => ctx.downloadFile(node)}
              className="px-4 py-2 rounded-lg bg-primary text-primary-foreground text-sm font-medium"
            >
              Descargar archivo
            </button>
          </div>
        ) : imageLoading ? (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="w-5 h-5 animate-spin" />
            Cargando imagen...
          </div>
        ) : error || imageLoadError || !resolvedSrc ? (
          <div className="text-center space-y-3">
            <p className="text-sm text-muted-foreground">
              No se pudo cargar la vista previa de esta imagen.
            </p>
            <button
              type="button"
              onClick={() => ctx.downloadFile(node)}
              className="px-4 py-2 rounded-lg bg-primary text-primary-foreground text-sm font-medium"
            >
              Descargar archivo
            </button>
          </div>
        ) : (
          <img
            key={resolvedSrc}
            src={resolvedSrc}
            alt={node.name}
            onError={() => setError(true)}
            style={{
              transform: `scale(${zoom}) rotate(${rotation}deg)`,
              transition: 'transform 150ms ease-out',
            }}
            className="max-h-full max-w-full object-contain rounded shadow-lg select-none"
            draggable={false}
          />
        )}
      </div>
    </div>
  );
};

export const imageViewerPlugin: FilePlugin = {
  id: 'image-viewer',
  name: 'Visor de imágenes',
  version: '1.0.0',
  icon: 'Image',
  kind: 'viewer',
  mimeTypes: ['image/*'],
  mimePatterns: ['image/*'],
  extensions: ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.avif'],
  priority: 80,
  Viewer: ImageViewerComponent,
  component: ImageViewerComponent,
};
