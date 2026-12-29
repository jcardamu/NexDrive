import React, { Suspense } from 'react';
import { Loader2 } from 'lucide-react';
import type { FilePlugin, PluginEditorProps } from '../types';

const LazyPdfStudioModal = React.lazy(() =>
  import('@/components/studios/pdf/PdfStudioModal').then((m) => ({
    default: m.PdfStudioModal,
  }))
);

const PdfStudioFallback: React.FC = () => (
  <div className="flex h-full w-full items-center justify-center gap-2 text-sm text-muted-foreground">
    <Loader2 className="w-5 h-5 animate-spin text-primary" />
    <span>Cargando PDF Studio...</span>
  </div>
);

const PdfStudioEditor: React.FC<PluginEditorProps> = ({
  node,
  inlineUrl,
  ctx,
  canEdit,
}) => (
  <Suspense fallback={<PdfStudioFallback />}>
    <LazyPdfStudioModal
      node={node}
      inlineUrl={inlineUrl}
      ctx={ctx}
      canEdit={canEdit}
      onClose={ctx.closeModal}
    />
  </Suspense>
);

export const pdfStudioPlugin: FilePlugin = {
  id: 'pdf-studio',
  name: 'Editor de PDF',
  version: '2.0.0',
  icon: 'FilePenLine',
  kind: 'editor',
  mimeTypes: ['application/pdf'],
  mimePatterns: ['application/pdf'],
  extensions: ['.pdf'],
  priority: 90,
  Editor: PdfStudioEditor,
  actions: [
    {
      id: 'edit-pdf',
      label: 'Editar PDF',
      icon: 'FilePenLine',
      requiresWrite: true,
      onExecute: (node, ctx) => {
        ctx.openEditor?.(node);
      },
    },
  ],
};
