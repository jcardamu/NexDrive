import React from 'react';
import { Download, Loader2, Music, Video } from 'lucide-react';
import { formatBytes } from '@/lib/format';
import { useStreamTicketUrl } from '@/lib/authenticatedMedia';
import type { FilePlugin, PluginViewerProps } from '../types';

const MediaViewerComponent: React.FC<PluginViewerProps> = ({
  node,
  inlineUrl,
  ctx,
}) => {
  const isAudio =
    node.mime_type.toLowerCase().startsWith('audio/') ||
    /\.(mp3|wav|ogg|flac|m4a|aac)$/i.test(node.name);
  const { src: resolvedSrc, loading, error } = useStreamTicketUrl(
    inlineUrl,
    node.size_bytes
  );

  return (
    <div className="flex flex-col h-full w-full items-center justify-center p-6 bg-black/90 text-white">
      {loading ? (
        <div className="flex items-center gap-2 text-sm text-zinc-300">
          <Loader2 className="w-5 h-5 animate-spin" />
          Preparando reproducción...
        </div>
      ) : error || !resolvedSrc ? (
        <div className="text-center space-y-3 max-w-md">
          <p className="text-sm text-zinc-200">
            {error || 'No se pudo preparar la reproducción de este archivo.'}
          </p>
          <button
            type="button"
            onClick={() => ctx.downloadFile(node)}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-white/10 hover:bg-white/20 text-white text-sm font-medium"
          >
            <Download className="w-4 h-4" />
            Descargar archivo
          </button>
        </div>
      ) : isAudio ? (
        <div className="w-full max-w-lg rounded-2xl bg-card text-card-foreground border p-8 shadow-2xl space-y-6">
          <div className="flex items-center gap-4">
            <div className="w-14 h-14 rounded-2xl bg-primary/15 text-primary flex items-center justify-center shrink-0">
              <Music className="w-7 h-7" />
            </div>
            <div className="min-w-0">
              <h3 className="font-semibold text-base truncate">{node.name}</h3>
              <p className="text-xs text-muted-foreground">
                {node.mime_type} · {formatBytes(node.size_bytes)}
              </p>
            </div>
          </div>
          <audio
            src={resolvedSrc}
            controls
            autoPlay={false}
            preload="metadata"
            className="w-full"
          />
          <div className="flex justify-end">
            <button
              type="button"
              onClick={() => ctx.downloadFile(node)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-medium hover:bg-accent"
            >
              <Download className="w-3.5 h-3.5" />
              Descargar audio
            </button>
          </div>
        </div>
      ) : (
        <div className="w-full max-w-5xl flex flex-col items-center gap-4">
          <video
            src={resolvedSrc}
            controls
            preload="metadata"
            className="max-h-[75vh] w-full rounded-xl shadow-2xl bg-black"
          />
          <div className="flex items-center justify-between w-full text-xs text-zinc-300 px-1">
            <span className="inline-flex items-center gap-1.5">
              <Video className="w-4 h-4" />
              {node.name} ({formatBytes(node.size_bytes)})
            </span>
            <button
              type="button"
              onClick={() => ctx.downloadFile(node)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-white font-medium"
            >
              <Download className="w-3.5 h-3.5" />
              Descargar vídeo
            </button>
          </div>
        </div>
      )}
    </div>
  );
};

export const mediaViewerPlugin: FilePlugin = {
  id: 'media-viewer',
  name: 'Reproductor multimedia',
  version: '1.0.0',
  icon: 'PlayCircle',
  kind: 'viewer',
  mimeTypes: ['video/*', 'audio/*'],
  mimePatterns: ['video/*', 'audio/*'],
  extensions: ['.mp4', '.webm', '.mov', '.mkv', '.mp3', '.wav', '.ogg', '.flac', '.m4a'],
  priority: 80,
  Viewer: MediaViewerComponent,
  component: MediaViewerComponent,
};
