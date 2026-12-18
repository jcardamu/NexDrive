import React, { useState } from 'react';
import { Check, Copy, Download, File as FileIcon, ShieldCheck } from 'lucide-react';
import { formatBytes, formatDateTime } from '@/lib/format';
import type { FilePlugin, PluginViewerProps } from '../types';

const FallbackViewerComponent: React.FC<PluginViewerProps> = ({ node, ctx }) => {
  const [copiedSha, setCopiedSha] = useState(false);

  const copySha = async () => {
    if (!node.sha256) return;
    await navigator.clipboard.writeText(node.sha256);
    setCopiedSha(true);
    ctx.toast('SHA-256 copiado al portapapeles', 'success');
    setTimeout(() => setCopiedSha(false), 1800);
  };

  return (
    <div className="flex items-center justify-center h-full w-full p-6">
      <div className="w-full max-w-md rounded-2xl border bg-card text-card-foreground shadow-xl p-7 space-y-6">
        <div className="flex flex-col items-center text-center gap-3">
          <div className="w-16 h-16 rounded-2xl bg-primary/10 text-primary flex items-center justify-center">
            <FileIcon className="w-8 h-8" />
          </div>
          <div className="space-y-1 max-w-full">
            <h3 className="text-lg font-semibold break-all">{node.name}</h3>
            <p className="text-xs text-muted-foreground">
              Vista previa no disponible para este formato
            </p>
          </div>
        </div>

        <div className="rounded-xl bg-muted/50 border p-4 space-y-2.5 text-xs">
          <div className="flex justify-between gap-4">
            <span className="text-muted-foreground">Tipo MIME</span>
            <span className="font-mono text-right break-all">{node.mime_type}</span>
          </div>
          <div className="flex justify-between gap-4">
            <span className="text-muted-foreground">Tamaño</span>
            <span className="font-medium">{formatBytes(node.size_bytes)}</span>
          </div>
          <div className="flex justify-between gap-4">
            <span className="text-muted-foreground">Modificado</span>
            <span className="font-medium">{formatDateTime(node.updated_at)}</span>
          </div>
          {node.sha256 && (
            <div className="pt-2 border-t space-y-1">
              <div className="flex items-center justify-between">
                <span className="text-muted-foreground inline-flex items-center gap-1">
                  <ShieldCheck className="w-3.5 h-3.5" /> SHA-256
                </span>
                <button
                  type="button"
                  onClick={copySha}
                  className="inline-flex items-center gap-1 text-primary hover:underline"
                >
                  {copiedSha ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                  {copiedSha ? 'Copiado' : 'Copiar'}
                </button>
              </div>
              <p className="font-mono text-[11px] break-all text-muted-foreground">
                {node.sha256}
              </p>
            </div>
          )}
        </div>

        <button
          type="button"
          onClick={() => ctx.downloadFile(node)}
          className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-primary text-primary-foreground text-sm font-medium hover:opacity-95 transition-opacity"
        >
          <Download className="w-4 h-4" />
          Descargar archivo
        </button>
      </div>
    </div>
  );
};

export const fallbackViewerPlugin: FilePlugin = {
  id: 'fallback-viewer',
  name: 'Información de archivo',
  version: '1.0.0',
  icon: 'File',
  kind: 'viewer',
  mimeTypes: ['*/*'],
  mimePatterns: ['*/*'],
  priority: -100,
  Viewer: FallbackViewerComponent,
  component: FallbackViewerComponent,
  actions: [
    {
      id: 'copy-sha256',
      label: 'Copiar hash SHA-256',
      icon: 'ShieldCheck',
      isVisible: (node) => Boolean(node.sha256),
      onExecute: async (node, ctx) => {
        if (!node.sha256) return;
        await navigator.clipboard.writeText(node.sha256);
        ctx.toast('Hash SHA-256 copiado al portapapeles', 'success');
      },
    },
  ],
};
