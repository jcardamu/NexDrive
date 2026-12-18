import React from 'react';
import { ImageStudioModal } from '@/components/studios/image/ImageStudioModal';
import type { FilePlugin, PluginEditorProps } from '../types';

const ImageStudioEditor: React.FC<PluginEditorProps> = ({
  node,
  inlineUrl,
  ctx,
  canEdit,
}) => (
  <ImageStudioModal
    node={node}
    inlineUrl={inlineUrl}
    ctx={ctx}
    canEdit={canEdit}
    onClose={ctx.closeModal}
  />
);

export const imageStudioPlugin: FilePlugin = {
  id: 'image-studio',
  name: 'Estudio de imagen',
  version: '2.0.0',
  icon: 'SlidersHorizontal',
  kind: 'editor',
  mimeTypes: ['image/*'],
  mimePatterns: ['image/*'],
  extensions: ['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif', '.avif', '.svg'],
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
  ],
};
