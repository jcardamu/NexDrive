import React, { Suspense } from 'react';
import { Loader2 } from 'lucide-react';
import type { FilePlugin, PluginEditorProps } from '../types';

export const NATIVE_TEXT_EDITOR_PLUGIN_ID = 'native-text-editor';

const LazyNativeTextEditorModal = React.lazy(() =>
  import('@/components/studios/markdown/NativeTextEditorModal').then((m) => ({
    default: m.NativeTextEditorModal,
  }))
);

const NativeTextEditorFallback: React.FC = () => (
  <div className="flex h-full w-full items-center justify-center gap-2 text-sm text-muted-foreground">
    <Loader2 className="w-5 h-5 animate-spin text-primary" />
    <span>Cargando editor de texto...</span>
  </div>
);

const NativeTextEditorWrapper: React.FC<PluginEditorProps> = ({
  node,
  inlineUrl,
  ctx,
  canEdit,
}) => (
  <Suspense fallback={<NativeTextEditorFallback />}>
    <LazyNativeTextEditorModal
      node={node}
      inlineUrl={inlineUrl}
      canEdit={canEdit}
      onClose={ctx.closeModal}
      onDownload={(n) => ctx.downloadFile(n)}
      onNodeUpdated={ctx.onNodeUpdated}
    />
  </Suspense>
);

/**
 * Always-active native CodeMirror 6 editor plugin (Mode OFF & Mode ON).
 * Registered strictly as an `editor` so `safeWebViewer` remains the read-only
 * sandboxed viewer for `.svg`/`.html`/`.xml` (`<iframe sandbox="">`).
 */
export const nativeTextEditorPlugin: FilePlugin = {
  id: NATIVE_TEXT_EDITOR_PLUGIN_ID,
  name: 'Editor de texto y código',
  version: '4.0.0',
  icon: 'FilePenLine',
  kind: 'editor',
  mimeTypes: [
    'text/*',
    'application/json',
    'application/x-yaml',
    'application/yaml',
    'application/javascript',
    'application/typescript',
    'application/xml',
    'text/xml',
    'application/xhtml+xml',
    'image/svg+xml',
    'application/sql',
    'application/toml',
    'application/x-sh',
  ],
  mimePatterns: [
    'text/*',
    'application/json',
    'application/x-yaml',
    'application/javascript',
  ],
  extensions: [
    '.md',
    '.markdown',
    '.txt',
    '.json',
    '.yaml',
    '.yml',
    '.xml',
    '.svg',
    '.csv',
    '.tsv',
    '.log',
    '.js',
    '.mjs',
    '.cjs',
    '.jsx',
    '.ts',
    '.tsx',
    '.go',
    '.py',
    '.rs',
    '.java',
    '.c',
    '.cpp',
    '.h',
    '.css',
    '.scss',
    '.html',
    '.htm',
    '.xhtml',
    '.sql',
    '.sh',
    '.toml',
    '.ini',
    '.env',
  ],
  priority: 80,
  Editor: NativeTextEditorWrapper,
  actions: [
    {
      id: 'edit-text-code',
      label: 'Editar con editor nativo',
      icon: 'FilePenLine',
      requiresWrite: true,
      onExecute: (node, ctx) => {
        ctx.openEditor?.(node);
      },
    },
  ],
};
