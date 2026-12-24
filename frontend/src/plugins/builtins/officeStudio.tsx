import React, { Suspense } from 'react';
import { Loader2 } from 'lucide-react';
import {
  CANONICAL_OFFICE_EXTENSIONS,
  normalizeExtension,
} from '@/stores/capabilitiesStore';
import type { FilePlugin, PluginEditorProps, PluginViewerProps } from '../types';

const LazyOfficeStudioModal = React.lazy(() =>
  import('@/components/studios/office/OfficeStudioModal').then((m) => ({
    default: m.OfficeStudioModal,
  }))
);

const LazyOfficeFallbackViewer = React.lazy(() =>
  import('@/components/studios/office/OfficeFallbackViewer').then((m) => ({
    default: m.OfficeFallbackViewerComponent,
  }))
);

const OfficeFallbackSpinner: React.FC<{ label?: string }> = ({
  label = 'Cargando Office Studio...',
}) => (
  <div className="flex h-full w-full items-center justify-center gap-2 text-sm text-muted-foreground">
    <Loader2 className="w-5 h-5 animate-spin text-primary" />
    <span>{label}</span>
  </div>
);

const OfficeFallbackViewerWrapper: React.FC<PluginViewerProps> = (props) => (
  <Suspense fallback={<OfficeFallbackSpinner label="Cargando vista previa..." />}>
    <LazyOfficeFallbackViewer {...props} />
  </Suspense>
);

export const OFFICE_STUDIO_PLUGIN_ID = 'office-studio';
export const OFFICE_FALLBACK_PLUGIN_ID = 'office-fallback-viewer';

const FALLBACK_ONLY_EXTENSIONS = CANONICAL_OFFICE_EXTENSIONS.filter(
  (ext) => ext !== 'csv' // Keep CSV viewable in code-text-viewer when Office is OFF
);

const EXT_MIME_MAP: Record<string, string[]> = {
  docx: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  xlsx: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  pptx: ['application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  odt: ['application/vnd.oasis.opendocument.text'],
  ods: ['application/vnd.oasis.opendocument.spreadsheet'],
  odp: ['application/vnd.oasis.opendocument.presentation'],
  rtf: ['application/rtf', 'text/rtf'],
  doc: ['application/msword'],
  xls: ['application/vnd.ms-excel'],
  ppt: ['application/vnd.ms-powerpoint'],
  csv: ['text/csv'],
};

function sanitizeOfficeExtensions(extensions: string[]): string[] {
  const out = new Set<string>();
  for (const raw of extensions) {
    const ext = normalizeExtension(raw);
    // Defense in depth: PDF Studio ALWAYS remains primary for .pdf!
    if (!ext || ext === 'pdf') continue;
    out.add(ext);
  }
  return Array.from(out);
}

function mimesForExtensions(extensions: string[]): string[] {
  const mimes = new Set<string>();
  for (const ext of extensions) {
    for (const m of EXT_MIME_MAP[ext] ?? []) {
      mimes.add(m);
    }
  }
  return Array.from(mimes);
}

const OfficeStudioViewer: React.FC<PluginViewerProps> = ({
  node,
  ctx,
  canEdit,
}) => (
  <Suspense fallback={<OfficeFallbackSpinner />}>
    <LazyOfficeStudioModal
      node={node}
      canEdit={Boolean(canEdit)}
      onClose={ctx.closeModal}
      onNodeUpdated={ctx.onNodeUpdated}
      onDownload={(n) => ctx.downloadFile(n)}
    />
  </Suspense>
);

const OfficeStudioEditor: React.FC<PluginEditorProps> = ({
  node,
  ctx,
  canEdit,
}) => (
  <Suspense fallback={<OfficeFallbackSpinner />}>
    <LazyOfficeStudioModal
      node={node}
      canEdit={canEdit}
      onClose={ctx.closeModal}
      onNodeUpdated={ctx.onNodeUpdated}
      onDownload={(n) => ctx.downloadFile(n)}
    />
  </Suspense>
);

export function createOfficeStudioPlugin(extensions: string[]): FilePlugin {
  const clean = sanitizeOfficeExtensions(extensions);
  const dotExts = clean.map((e) => `.${e}`);
  const mimes = mimesForExtensions(clean);

  return {
    id: OFFICE_STUDIO_PLUGIN_ID,
    name: 'Office Studio (Collabora Online)',
    version: '4.0.0',
    icon: 'FileText',
    kind: 'editor',
    mimeTypes: mimes,
    mimePatterns: mimes,
    extensions: dotExts,
    priority: 95,
    Viewer: OfficeStudioViewer,
    Editor: OfficeStudioEditor,
    actions: [
      {
        id: 'open-office-studio',
        label: 'Abrir en Office Studio',
        icon: 'FileText',
        requiresWrite: false,
        onExecute: (node, ctx) => {
          ctx.openEditor?.(node);
        },
      },
    ],
  };
}

export function createOfficeFallbackPlugin(): FilePlugin {
  const dotExts = FALLBACK_ONLY_EXTENSIONS.map((e) => `.${e}`);
  const mimes = mimesForExtensions([...FALLBACK_ONLY_EXTENSIONS]);

  return {
    id: OFFICE_FALLBACK_PLUGIN_ID,
    name: 'Resumen de documento Office',
    version: '4.0.0',
    icon: 'FileText',
    kind: 'viewer',
    mimeTypes: mimes,
    mimePatterns: mimes,
    extensions: dotExts,
    priority: 75,
    Viewer: OfficeFallbackViewerWrapper,
    component: OfficeFallbackViewerWrapper,
  };
}
