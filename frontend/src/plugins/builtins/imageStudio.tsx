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
  ],
};
