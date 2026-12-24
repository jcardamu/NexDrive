import React, { Suspense, useEffect, useMemo, useState } from 'react';
import type { HLJSApi } from 'highlight.js';
import { Check, Code2, Copy, Download, Eye, Loader2 } from 'lucide-react';
import { fetchAuthenticatedText } from '@/lib/authenticatedMedia';
import { formatBytes, getFileExtension } from '@/lib/format';
import type { FilePlugin, PluginViewerProps } from '../types';

const LazyMarkdownPreview = React.lazy(() =>
  import('@/components/studios/markdown/MarkdownPreview').then((m) => ({
    default: m.MarkdownPreview,
  }))
);

let hljsLoadPromise: Promise<HLJSApi> | null = null;
let cachedHljs: HLJSApi | null = null;

function loadHljs(): Promise<HLJSApi> {
  if (cachedHljs) return Promise.resolve(cachedHljs);
  if (!hljsLoadPromise) {
    hljsLoadPromise = Promise.all([
      import('highlight.js'),
      import('highlight.js/styles/github-dark.css'),
    ]).then(([mod]) => {
      cachedHljs = mod.default;
      return mod.default;
    });
  }
  return hljsLoadPromise;
}

const MAX_PREVIEW_BYTES = 2 * 1024 * 1024; // 2 MiB safe text limit

const EXT_TO_LANG: Record<string, string> = {
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.jsx': 'javascript',
  '.json': 'json',
  '.yaml': 'yaml',
  '.yml': 'yaml',
  '.md': 'markdown',
  '.markdown': 'markdown',
  '.go': 'go',
  '.py': 'python',
  '.rs': 'rust',
  '.java': 'java',
  '.c': 'c',
  '.cpp': 'cpp',
  '.h': 'c',
  '.css': 'css',
  '.scss': 'scss',
  '.html': 'xml',
  '.htm': 'xml',
  '.xhtml': 'xml',
  '.xml': 'xml',
  '.svg': 'xml',
  '.sql': 'sql',
  '.sh': 'bash',
  '.bash': 'bash',
  '.toml': 'ini',
  '.ini': 'ini',
  '.txt': 'plaintext',
  '.log': 'plaintext',
  '.csv': 'plaintext',
};

const CodeTextViewerComponent: React.FC<PluginViewerProps> = ({
  node,
  inlineUrl,
  ctx,
}) => {
  const [content, setContent] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const ext = getFileExtension(node.name).toLowerCase();
  const isMarkdown =
    ext === '.md' ||
    ext === '.markdown' ||
    (!ext && node.mime_type.toLowerCase().includes('markdown'));
  const [mdMode, setMdMode] = useState<'rendered' | 'raw'>('rendered');

  useEffect(() => {
    if (node.size_bytes > MAX_PREVIEW_BYTES) {
      setLoading(false);
      setError(
        `El archivo (${formatBytes(node.size_bytes)}) supera el límite de vista previa de texto (2 MB).`
      );
      return;
    }

    const controller = new AbortController();
    setLoading(true);
    setError(null);

    fetchAuthenticatedText(inlineUrl, controller.signal)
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

  const [hljs, setHljs] = useState<HLJSApi | null>(() => cachedHljs);

  useEffect(() => {
    if (hljs || (isMarkdown && mdMode === 'rendered')) return;
    let cancelled = false;
    void loadHljs().then((api) => {
      if (!cancelled) setHljs(api);
    });
    return () => {
      cancelled = true;
    };
  }, [hljs, isMarkdown, mdMode]);

  const highlightedHtml = useMemo(() => {
    if (!content) return '';
    if (!hljs) {
      return content
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
    }
    const lang = EXT_TO_LANG[ext];
    try {
      if (lang && hljs.getLanguage(lang)) {
        return hljs.highlight(content, { language: lang }).value;
      }
      return hljs.highlightAuto(content).value;
    } catch {
      return content
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
    }
  }, [content, ext, hljs]);

  const handleCopy = async () => {
    await navigator.clipboard.writeText(content);
    setCopied(true);
    ctx.toast('Contenido copiado al portapapeles', 'success');
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div className="flex flex-col h-full w-full">
      <div className="flex flex-wrap items-center justify-between gap-2 px-2.5 sm:px-4 py-2 border-b bg-card/80 backdrop-blur-sm shrink-0">
        <div className="flex items-center gap-1.5 sm:gap-2 text-xs text-muted-foreground min-w-0 max-w-full">
          <span className="font-mono bg-muted px-2 py-0.5 rounded text-foreground truncate max-w-[140px] sm:max-w-none shrink-0">
            {EXT_TO_LANG[ext] ?? node.mime_type}
          </span>
          <span className="shrink-0 whitespace-nowrap">{formatBytes(node.size_bytes)}</span>
          {!loading && !error && (
            <span className="shrink-0 whitespace-nowrap">· {content.split('\n').length} líneas</span>
          )}
        </div>

        <div className="flex items-center gap-1 sm:gap-1.5 shrink-0 ml-auto flex-wrap justify-end">
          {isMarkdown && (
            <div className="inline-flex rounded-lg border p-0.5 bg-muted/50 sm:mr-1 shrink-0">
              <button
                type="button"
                onClick={() => setMdMode('rendered')}
                className={`inline-flex items-center gap-1 px-2 sm:px-2.5 py-1 rounded-md text-xs font-medium transition-colors whitespace-nowrap ${
                  mdMode === 'rendered'
                    ? 'bg-background text-foreground shadow-sm'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                <Eye className="w-3.5 h-3.5 shrink-0" />
                Vista previa
              </button>
              <button
                type="button"
                onClick={() => setMdMode('raw')}
                className={`inline-flex items-center gap-1 px-2 sm:px-2.5 py-1 rounded-md text-xs font-medium transition-colors whitespace-nowrap ${
                  mdMode === 'raw'
                    ? 'bg-background text-foreground shadow-sm'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                <Code2 className="w-3.5 h-3.5 shrink-0" />
                Código
              </button>
            </div>
          )}

          {!loading && !error && (
            <button
              type="button"
              onClick={handleCopy}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md hover:bg-accent text-xs font-medium shrink-0 whitespace-nowrap"
            >
              {copied ? <Check className="w-3.5 h-3.5 text-emerald-500 shrink-0" /> : <Copy className="w-3.5 h-3.5 shrink-0" />}
              Copiar
            </button>
          )}
          <button
            type="button"
            onClick={() => ctx.downloadFile(node)}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md hover:bg-accent text-xs font-medium shrink-0 whitespace-nowrap"
          >
            <Download className="w-3.5 h-3.5 shrink-0" />
            Descargar
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-auto">
        {loading ? (
          <div className="flex items-center justify-center h-full gap-2 text-sm text-muted-foreground">
            <Loader2 className="w-5 h-5 animate-spin" />
            Cargando contenido...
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
        ) : isMarkdown && mdMode === 'rendered' ? (
          <Suspense
            fallback={
              <div className="flex items-center justify-center h-full gap-2 text-sm text-muted-foreground">
                <Loader2 className="w-5 h-5 animate-spin" />
                Cargando vista previa Markdown...
              </div>
            }
          >
            <LazyMarkdownPreview content={content} />
          </Suspense>
        ) : (
          <div className="min-h-full bg-[#0d1117] text-zinc-100 p-3 sm:p-5 font-mono text-xs sm:text-sm leading-6 overflow-x-auto">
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

const LazyCodeTextViewer = React.lazy(() =>
  loadHljs().then(() => ({ default: CodeTextViewerComponent }))
);

const CodeTextViewerWrapper: React.FC<PluginViewerProps> = (props) => (
  <Suspense
    fallback={
      <div className="flex h-full w-full items-center justify-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="w-5 h-5 animate-spin text-primary" />
        <span>Cargando visor de código...</span>
      </div>
    }
  >
    <LazyCodeTextViewer {...props} />
  </Suspense>
);

export const codeTextViewerPlugin: FilePlugin = {
  id: 'code-text-viewer',
  name: 'Visor de código y texto',
  version: '1.0.0',
  icon: 'FileCode',
  kind: 'viewer',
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
    '.txt', '.md', '.markdown', '.json', '.yaml', '.yml', '.xml', '.csv', '.tsv', '.log',
    '.js', '.mjs', '.jsx', '.ts', '.tsx', '.go', '.py', '.rs', '.java', '.c', '.cpp', '.h',
    '.css', '.scss', '.html', '.htm', '.xhtml', '.sql', '.sh', '.toml', '.ini', '.env',
  ],
  priority: 70,
  Viewer: CodeTextViewerWrapper,
  component: CodeTextViewerWrapper,
};
