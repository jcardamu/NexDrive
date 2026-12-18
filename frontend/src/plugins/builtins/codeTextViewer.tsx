import React, { useEffect, useMemo, useState } from 'react';
import hljs from 'highlight.js';
import 'highlight.js/styles/github-dark.css';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Check, Code2, Copy, Download, Eye, Loader2 } from 'lucide-react';
import { useAuthStore } from '@/stores/authStore';
import { formatBytes, getFileExtension } from '@/lib/format';
import type { FilePlugin, PluginViewerProps } from '../types';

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

  const ext = getFileExtension(node.name);
  const isMarkdown =
    node.mime_type.toLowerCase().includes('markdown') ||
    ext === '.md' ||
    ext === '.markdown';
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

  const highlightedHtml = useMemo(() => {
    if (!content) return '';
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
  }, [content, ext]);

  const handleCopy = async () => {
    await navigator.clipboard.writeText(content);
    setCopied(true);
    ctx.toast('Contenido copiado al portapapeles', 'success');
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div className="flex flex-col h-full w-full">
      <div className="flex items-center justify-between px-4 py-2 border-b bg-card/80 backdrop-blur-sm">
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <span className="font-mono bg-muted px-2 py-0.5 rounded text-foreground">
            {EXT_TO_LANG[ext] ?? node.mime_type}
          </span>
          <span>{formatBytes(node.size_bytes)}</span>
          {!loading && !error && (
            <span>· {content.split('\n').length} líneas</span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {isMarkdown && (
            <div className="inline-flex rounded-lg border p-0.5 bg-muted/50 mr-1">
              <button
                type="button"
                onClick={() => setMdMode('rendered')}
                className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium transition-colors ${
                  mdMode === 'rendered'
                    ? 'bg-background text-foreground shadow-sm'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                <Eye className="w-3.5 h-3.5" />
                Vista previa
              </button>
              <button
                type="button"
                onClick={() => setMdMode('raw')}
                className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium transition-colors ${
                  mdMode === 'raw'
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
          <article className="max-w-4xl mx-auto p-8 space-y-4 text-sm leading-7 [&_h1]:text-2xl [&_h1]:font-bold [&_h1]:border-b [&_h1]:pb-2 [&_h2]:text-xl [&_h2]:font-semibold [&_h2]:mt-6 [&_h3]:text-lg [&_h3]:font-semibold [&_p]:my-3 [&_ul]:list-disc [&_ul]:pl-6 [&_ol]:list-decimal [&_ol]:pl-6 [&_code]:bg-muted [&_code]:px-1.5 [&_code]:py-0.5 [&_code]:rounded [&_code]:font-mono [&_code]:text-xs [&_pre]:bg-[#0d1117] [&_pre]:text-zinc-100 [&_pre]:p-4 [&_pre]:rounded-lg [&_pre]:overflow-x-auto [&_pre_code]:bg-transparent [&_pre_code]:p-0 [&_blockquote]:border-l-4 [&_blockquote]:border-primary/40 [&_blockquote]:pl-4 [&_blockquote]:italic [&_a]:text-primary [&_a]:underline [&_table]:w-full [&_table]:border-collapse [&_th]:border [&_th]:px-3 [&_th]:py-1.5 [&_th]:bg-muted [&_td]:border [&_td]:px-3 [&_td]:py-1.5">
            <ReactMarkdown remarkPlugins={[remarkGfm]}>{content}</ReactMarkdown>
          </article>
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
  Viewer: CodeTextViewerComponent,
  component: CodeTextViewerComponent,
};
