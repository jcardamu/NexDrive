import React, { Suspense } from 'react';
import { Loader2 } from 'lucide-react';
import type { FilePlugin, PluginEditorProps } from '../types';

const LazyImageStudioModal = React.lazy(() =>
  import('@/components/studios/image/ImageStudioModal').then((m) => ({
    default: m.ImageStudioModal,
  }))
);

const ImageStudioFallback: React.FC = () => (
  <div className="flex h-full w-full items-center justify-center gap-2 text-sm text-muted-foreground">
    <Loader2 className="w-5 h-5 animate-spin text-primary" />
    <span>Cargando estudio de imagen...</span>
  </div>
);

const ImageStudioEditor: React.FC<PluginEditorProps> = ({
  node,
  inlineUrl,
  ctx,
  canEdit,
  initialTab,
  autoExtractBackground,
}) => (
  <Suspense fallback={<ImageStudioFallback />}>
    <LazyImageStudioModal
      node={node}
      inlineUrl={inlineUrl}
      ctx={ctx}
      canEdit={canEdit}
      initialTab={initialTab}
      autoExtractBackground={autoExtractBackground}
      onClose={ctx.closeModal}
    />
  </Suspense>
);

export const imageStudioPlugin: FilePlugin = {
  id: 'image-studio',
  name: 'Estudio de imagen',
  version: '2.0.0',
  icon: 'SlidersHorizontal',
  kind: 'editor',
  mimeTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/bmp', 'image/gif', 'image/avif'],
  mimePatterns: ['image/png', 'image/jpeg', 'image/webp', 'image/bmp', 'image/gif', 'image/avif'],
  extensions: ['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif', '.avif'],
  priority: 90,
  Editor: ImageStudioEditor,
  actions: [
    {
      id: 'edit-image',
      label: 'Editar imagen',
      icon: 'SlidersHorizontal',
      requiresWrite: true,
      onExecute: (node, ctx) => {
        ctx.openEditor?.(node);
      },
    },
    {
      id: 'remove-bg',
      label: 'Quitar fondo',
      icon: 'Sparkles',
      requiresWrite: true,
      onExecute: (node, ctx) => {
        ctx.openEditor?.(node, { tab: 'background', autoExtract: true });
      },
    },
  ],
};
