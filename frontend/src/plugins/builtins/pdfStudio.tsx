import React from 'react';
import { PdfStudioModal } from '@/components/studios/pdf/PdfStudioModal';
import type { FilePlugin, PluginEditorProps } from '../types';

const PdfStudioEditor: React.FC<PluginEditorProps> = ({
  node,
  inlineUrl,
  ctx,
  canEdit,
}) => (
  <PdfStudioModal
    node={node}
    inlineUrl={inlineUrl}
    ctx={ctx}
    canEdit={canEdit}
    onClose={ctx.closeModal}
  />
);

export const pdfStudioPlugin: FilePlugin = {
  id: 'pdf-studio',
  name: 'PDF Studio',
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
