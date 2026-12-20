import React, { useEffect, useState } from 'react';
import { Check, Code2, Copy, Download, Eye, Loader2, ShieldCheck } from 'lucide-react';
import { useAuthStore } from '@/stores/authStore';
import { formatBytes, getFileExtension } from '@/lib/format';
import type { FilePlugin, PluginViewerProps } from '../types';

type HljsApi = typeof import('highlight.js')['default'];
let hljsLoader: Promise<HljsApi> | null = null;
function loadHljs(): Promise<HljsApi> {
  if (!hljsLoader) {
    hljsLoader = Promise.all([
      import('highlight.js'),
      import('highlight.js/styles/github-dark.css'),
    ]).then(([mod]) => mod.default);
  }
  return hljsLoader;
}

function escapeHtml(raw: string): string {
  return raw.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const MAX_PREVIEW_BYTES = 2 * 1024 * 1024; // 2 MiB safe text limit

const SafeWebViewerComponent: React.FC<PluginViewerProps> = ({
  node,
  inlineUrl,
  ctx,
}) => {
  const ext = getFileExtension(node.name);
  const mime = (node.mime_type || '').toLowerCase();
  const isSvg = ext === '.svg' || mime === 'image/svg+xml';
  const isHtml =
    ext === '.html' ||
    ext === '.htm' ||
    ext === '.xhtml' ||
    mime === 'text/html' ||
    mime === 'application/xhtml+xml';
  const canRenderSandbox = isSvg || isHtml;

  const [mode, setMode] = useState<'sandbox' | 'code'>(isSvg ? 'sandbox' : 'code');
  const [content, setContent] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setMode(isSvg ? 'sandbox' : 'code');
  }, [node.id, isSvg]);

  useEffect(() => {
    if (node.size_bytes > MAX_PREVIEW_BYTES) {
      setLoading(false);
      setError(
        `El archivo (${formatBytes(node.size_bytes)}) supera el límite de vista previa segura (2 MB).`
      );
      return;
    }

    const controller = new AbortController();
    setLoading(true);
    setError(null);

    const token = useAuthStore.getState().accessToken;
    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;

    fetch(inlineUrl, {
      credentials: 'include',
      headers,
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) throw new Error(`Error ${res.status} al cargar el archivo`);
        return res.text();
      })
      .then((text) => {
        setContent(text);
        setLoading(false);
      })
      .catch((err) => {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setError(err instanceof Error ? err.message : 'Error al leer el archivo');
        setLoading(false);
      });

    return () => controller.abort();
  }, [inlineUrl, node.size_bytes]);

  const [highlightedHtml, setHighlightedHtml] = useState('');

  useEffect(() => {
    if (!content) {
      setHighlightedHtml('');
      return;
    }
    let cancelled = false;
    setHighlightedHtml(escapeHtml(content));
    void loadHljs()
      .then((hljs) => {
        if (cancelled) return;
        const result = hljs.getLanguage('xml')
          ? hljs.highlight(content, { language: 'xml' }).value
          : hljs.highlightAuto(content).value;
        setHighlightedHtml(result);
      })
      .catch(() => {
        // Keep escaped plain text fallback
      });
    return () => {
      cancelled = true;
    };
  }, [content]);

  const handleCopy = async () => {
    await navigator.clipboard.writeText(content);
    setCopied(true);
    ctx.toast('Código copiado al portapapeles', 'success');
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div className="flex flex-col h-full w-full">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 border-b bg-card/80 backdrop-blur-sm">
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 font-medium">
            <ShieldCheck className="w-3.5 h-3.5" />
            Entorno aislado (sin scripts)
          </span>
          <span>{formatBytes(node.size_bytes)}</span>
        </div>

        <div className="flex items-center gap-1.5">
          {canRenderSandbox && (
            <div className="inline-flex rounded-lg border p-0.5 bg-muted/50 mr-1">
              <button
                type="button"
                onClick={() => setMode('sandbox')}
                className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium transition-colors ${
                  mode === 'sandbox'
                    ? 'bg-background text-foreground shadow-sm'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                <Eye className="w-3.5 h-3.5" />
                Vista aislada
              </button>
              <button
                type="button"
                onClick={() => setMode('code')}
                className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium transition-colors ${
                  mode === 'code'
                    ? 'bg-background text-foreground shadow-sm'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                <Code2 className="w-3.5 h-3.5" />
                Código
              </button>
            </div>
          )}

          {!loading && !error && (
            <button
              type="button"
              onClick={handleCopy}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md hover:bg-accent text-xs font-medium"
            >
              {copied ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
              Copiar
            </button>
          )}

          <button
            type="button"
            onClick={() => ctx.downloadFile(node)}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md hover:bg-accent text-xs font-medium"
          >
            <Download className="w-3.5 h-3.5" />
            Descargar
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-auto">
        {loading ? (
          <div className="flex items-center justify-center h-full gap-2 text-sm text-muted-foreground">
            <Loader2 className="w-5 h-5 animate-spin" />
            Cargando vista previa segura...
          </div>
        ) : error ? (
          <div className="flex flex-col items-center justify-center h-full gap-3 p-6 text-center">
            <p className="text-sm text-muted-foreground">{error}</p>
            <button
              type="button"
              onClick={() => ctx.downloadFile(node)}
              className="px-4 py-2 rounded-lg bg-primary text-primary-foreground text-sm font-medium"
            >
              Descargar archivo
            </button>
          </div>
        ) : canRenderSandbox && mode === 'sandbox' ? (
          <div className="h-full w-full p-4 bg-muted/20 flex items-center justify-center">
            <iframe
              title={`Vista previa aislada de ${node.name}`}
              sandbox=""
              srcDoc={content}
              className="w-full h-full rounded-xl border bg-white shadow-sm"
            />
          </div>
        ) : (
          <div className="min-h-full bg-[#0d1117] text-zinc-100 p-5 font-mono text-xs sm:text-sm leading-6 overflow-x-auto">
            <pre>
              <code
                className="hljs !bg-transparent !p-0"
                dangerouslySetInnerHTML={{ __html: highlightedHtml }}
              />
            </pre>
          </div>
        )}
      </div>
    </div>
  );
};

export const safeWebViewerPlugin: FilePlugin = {
  id: 'safe-web-viewer',
  name: 'Visor seguro SVG / HTML / XML',
  version: '1.0.0',
  icon: 'ShieldCheck',
  kind: 'viewer',
  mimeTypes: [
    'image/svg+xml',
    'text/html',
    'application/xhtml+xml',
    'application/xml',
    'text/xml',
  ],
  mimePatterns: [
    'image/svg+xml',
    'text/html',
    'application/xhtml+xml',
    'application/xml',
    'text/xml',
  ],
  extensions: ['.svg', '.html', '.htm', '.xhtml', '.xml'],
  priority: 85,
  Viewer: SafeWebViewerComponent,
  component: SafeWebViewerComponent,
};
