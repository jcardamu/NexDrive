import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { EditorState, Compartment } from '@codemirror/state';
import {
  EditorView,
  keymap,
  lineNumbers,
  highlightActiveLine,
  highlightActiveLineGutter,
  drawSelection,
} from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import {
  defaultHighlightStyle,
  syntaxHighlighting,
  bracketMatching,
  indentOnInput,
} from '@codemirror/language';
import { markdown } from '@codemirror/lang-markdown';
import { json } from '@codemirror/lang-json';
import { yaml } from '@codemirror/lang-yaml';
import { javascript } from '@codemirror/lang-javascript';
import { python } from '@codemirror/lang-python';
import { sql } from '@codemirror/lang-sql';
import { html } from '@codemirror/lang-html';
import { css } from '@codemirror/lang-css';
import { xml } from '@codemirror/lang-xml';
import { oneDark } from '@codemirror/theme-one-dark';
import {
  AlertCircle,
  ArrowLeft,
  Bold,
  CheckCircle2,
  Code2,
  Columns2,
  Download,
  Eye,
  FileDown,
  Heading1,
  Heading2,
  Heading3,
  Image as ImageIcon,
  Italic,
  List,
  ListChecks,
  ListOrdered,
  Loader2,
  Quote,
  Save,
  Table,
} from 'lucide-react';
import { toast } from 'sonner';
import { api, ApiError } from '@/api/client';
import { fetchAuthenticatedText } from '@/lib/authenticatedMedia';
import { formatBytes, getFileExtension } from '@/lib/format';
import { useCapabilitiesStore } from '@/stores/capabilitiesStore';
import { useThemeStore } from '@/stores/themeStore';
import { MarkdownPreview } from './MarkdownPreview';
import type { DriveNode } from '@/types/api';

const MAX_EDIT_BYTES = 10 * 1024 * 1024; // Matches backend PUT /nodes/{id}/content 10 MiB limit
const AUTOSAVE_DELAY_MS = 3000;

interface NativeTextEditorModalProps {
  node: DriveNode;
  inlineUrl: string;
  canEdit: boolean;
  onClose: () => void;
  onDownload?: (node: DriveNode) => void;
  onNodeUpdated?: (node: DriveNode) => void;
}

function resolveEffectiveDark(mode: 'light' | 'dark' | 'system'): boolean {
  if (mode === 'dark') return true;
  if (mode === 'light') return false;
  if (typeof window !== 'undefined' && window.matchMedia) {
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  }
  return false;
}

function languageExtensionForFile(filename: string, mime: string) {
  const ext = getFileExtension(filename).toLowerCase();
  const m = (mime || '').toLowerCase();

  if (ext === '.md' || ext === '.markdown' || m.includes('markdown')) return markdown();
  if (ext === '.json' || m.includes('json')) return json();
  if (ext === '.yaml' || ext === '.yml' || m.includes('yaml')) return yaml();
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') return javascript();
  if (ext === '.jsx') return javascript({ jsx: true });
  if (ext === '.ts') return javascript({ typescript: true });
  if (ext === '.tsx') return javascript({ typescript: true, jsx: true });
  if (ext === '.py' || m.includes('python')) return python();
  if (ext === '.sql' || m.includes('sql')) return sql();
  if (ext === '.html' || ext === '.htm' || m === 'text/html') return html();
  if (ext === '.css' || ext === '.scss' || m === 'text/css') return css();
  if (ext === '.xml' || ext === '.svg' || ext === '.xhtml' || m.includes('xml')) return xml();
  return null;
}

function languageLabel(filename: string, mime: string): string {
  const ext = getFileExtension(filename).toLowerCase();
  const map: Record<string, string> = {
    '.md': 'Markdown',
    '.markdown': 'Markdown',
    '.json': 'JSON',
    '.yaml': 'YAML',
    '.yml': 'YAML',
    '.js': 'JavaScript',
    '.mjs': 'JavaScript',
    '.jsx': 'JSX',
    '.ts': 'TypeScript',
    '.tsx': 'TSX',
    '.py': 'Python',
    '.sql': 'SQL',
    '.html': 'HTML',
    '.htm': 'HTML',
    '.css': 'CSS',
    '.scss': 'SCSS',
    '.xml': 'XML',
    '.svg': 'SVG (texto)',
    '.txt': 'Texto',
    '.log': 'Log',
    '.csv': 'CSV',
    '.tsv': 'TSV',
    '.go': 'Go',
    '.sh': 'Shell',
    '.toml': 'TOML',
    '.ini': 'INI',
  };
  return map[ext] ?? mime ?? 'Texto';
}

const lightThemeExtension = EditorView.theme({
  '&': {
    backgroundColor: 'transparent',
    color: 'inherit',
    height: '100%',
    fontSize: '13.5px',
  },
  '.cm-scroller': {
    overflow: 'auto',
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace',
    lineHeight: '1.6',
  },
  '.cm-gutters': {
    backgroundColor: 'rgba(148, 163, 184, 0.08)',
    borderRight: '1px solid rgba(148, 163, 184, 0.2)',
    color: '#64748b',
  },
  '.cm-content': {
    padding: '16px 0',
  },
});

const darkBaseSizing = EditorView.theme({
  '&': { height: '100%', fontSize: '13.5px' },
  '.cm-scroller': {
    overflow: 'auto',
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace',
    lineHeight: '1.6',
  },
  '.cm-content': {
    padding: '16px 0',
  },
});

export const NativeTextEditorModal: React.FC<NativeTextEditorModalProps> = ({
  node,
  inlineUrl,
  canEdit,
  onClose,
  onDownload,
  onNodeUpdated,
}) => {
  const queryClient = useQueryClient();
  const themeMode = useThemeStore((s) => s.mode);
  const converterEnabled = useCapabilitiesStore((s) => s.converterEnabled);
  const isDark = resolveEffectiveDark(themeMode);

  const ext = getFileExtension(node.name).toLowerCase();
  const isMarkdown =
    ext === '.md' ||
    ext === '.markdown' ||
    (!ext && node.mime_type.toLowerCase().includes('markdown'));

  const [viewMode, setViewMode] = useState<'edit' | 'split' | 'preview'>(() => {
    if (!isMarkdown) return 'edit';
    if (!canEdit) return 'preview';
    const isSmall = typeof window !== 'undefined' && window.innerWidth < 768;
    return isSmall ? 'edit' : 'split';
  });
  const [content, setContent] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveState, setSaveState] = useState<'saved' | 'dirty' | 'saving' | 'error'>('saved');
  const [saveError, setSaveError] = useState<string | null>(null);
  const [exportingPdf, setExportingPdf] = useState(false);

  // Inline rename state
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState(node.name);
  const [savingName, setSavingName] = useState(false);

  const editorHostRef = useRef<HTMLDivElement | null>(null);
  const editorViewRef = useRef<EditorView | null>(null);
  const previewScrollRef = useRef<HTMLDivElement | null>(null);
  const syncScrollLockRef = useRef<'editor' | 'preview' | null>(null);
  const themeCompartmentRef = useRef(new Compartment());
  const readOnlyCompartmentRef = useRef(new Compartment());
  const lastSavedContentRef = useRef('');
  const currentVersionIdRef = useRef<string | null>(node.current_version_id ?? null);
  const autosaveTimerRef = useRef<number | null>(null);
  const contentRef = useRef('');
  const savingRef = useRef(false);
  const exportingRef = useRef(false);

  useEffect(() => {
    setNameDraft(node.name);
    setEditingName(false);
  }, [node.id, node.name]);

  useEffect(() => {
    currentVersionIdRef.current = node.current_version_id ?? null;
  }, [node.current_version_id]);

  // Fetch initial text content
  useEffect(() => {
    if (node.size_bytes > MAX_EDIT_BYTES) {
      setLoading(false);
      setLoadError(
        `El archivo (${formatBytes(node.size_bytes)}) supera el límite de edición en línea (10 MB).`
      );
      return;
    }

    const controller = new AbortController();
    setLoading(true);
    setLoadError(null);

    fetchAuthenticatedText(inlineUrl, controller.signal)
      .then((text) => {
        lastSavedContentRef.current = text;
        contentRef.current = text;
        setContent(text);
        setSaveState('saved');
        setLoading(false);
      })
      .catch((err) => {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setLoadError(err instanceof Error ? err.message : 'Error al leer el archivo');
        setLoading(false);
      });

    return () => controller.abort();
  }, [inlineUrl, node.size_bytes]);

  const performSave = useCallback(
    async (textToSave: string, silent = false) => {
      if (!canEdit || savingRef.current) return;
      if (textToSave === lastSavedContentRef.current) {
        setSaveState('saved');
        return;
      }

      if (autosaveTimerRef.current !== null) {
        window.clearTimeout(autosaveTimerRef.current);
        autosaveTimerRef.current = null;
      }

      savingRef.current = true;
      setSaveState('saving');
      setSaveError(null);

      try {
        const updated = await api.saveNodeContent(
          node.id,
          textToSave,
          currentVersionIdRef.current
        );
        lastSavedContentRef.current = textToSave;
        currentVersionIdRef.current = updated.current_version_id ?? null;
        onNodeUpdated?.(updated);
        setSaveState('saved');
        void queryClient.invalidateQueries({ queryKey: ['nodes'] });
        void queryClient.invalidateQueries({ queryKey: ['node-versions', node.id] });
        void queryClient.invalidateQueries({ queryKey: ['auth', 'me'] });
        if (!silent) {
          toast.success('Guardado');
        }
      } catch (err) {
        const msg =
          err instanceof ApiError && err.status === 409
            ? 'Conflicto de versión: el archivo fue modificado externamente.'
            : err instanceof Error
            ? err.message
            : 'No se pudo guardar el archivo';
        setSaveState('error');
        setSaveError(msg);
        toast.error(msg);
      } finally {
        savingRef.current = false;
      }
    },
    [canEdit, node.id, onNodeUpdated, queryClient]
  );

  const performSaveRef = useRef(performSave);
  performSaveRef.current = performSave;

  const scheduleAutosave = useCallback(
    (nextText: string) => {
      if (!canEdit) return;
      if (nextText === lastSavedContentRef.current) {
        setSaveState('saved');
        return;
      }
      setSaveState('dirty');
      if (autosaveTimerRef.current !== null) {
        window.clearTimeout(autosaveTimerRef.current);
      }
      autosaveTimerRef.current = window.setTimeout(() => {
        void performSaveRef.current(contentRef.current, true);
      }, AUTOSAVE_DELAY_MS);
    },
    [canEdit]
  );

  useEffect(() => {
    return () => {
      if (autosaveTimerRef.current !== null) {
        window.clearTimeout(autosaveTimerRef.current);
      }
    };
  }, []);

  // Global Ctrl+S / Cmd+S shortcut (ignore if CodeMirror already handled it)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (canEdit && !loading && !loadError) {
          void performSave(contentRef.current, false);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [canEdit, loading, loadError, performSave]);

  const langExt = useMemo(
    () => languageExtensionForFile(node.name, node.mime_type),
    [node.name, node.mime_type]
  );

  // Mount / tear down CodeMirror 6 instance when editor pane is visible
  useEffect(() => {
    if (loading || loadError || viewMode === 'preview' || !editorHostRef.current) {
      return;
    }

    const themeCompartment = themeCompartmentRef.current;
    const readOnlyCompartment = readOnlyCompartmentRef.current;

    const extensions = [
      lineNumbers(),
      highlightActiveLine(),
      highlightActiveLineGutter(),
      drawSelection(),
      history(),
      indentOnInput(),
      bracketMatching(),
      syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
      EditorView.lineWrapping,
      keymap.of([
        ...defaultKeymap,
        ...historyKeymap,
        indentWithTab,
        {
          key: 'Mod-s',
          run: () => {
            if (canEdit) {
              void performSaveRef.current(contentRef.current, false);
            }
            return true;
          },
        },
      ]),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          const text = update.state.doc.toString();
          contentRef.current = text;
          setContent(text);
          scheduleAutosave(text);
        }
      }),
      themeCompartment.of(isDark ? [oneDark, darkBaseSizing] : [lightThemeExtension]),
      readOnlyCompartment.of(EditorState.readOnly.of(!canEdit)),
    ];

    if (langExt) {
      extensions.push(langExt);
    }

    const state = EditorState.create({
      doc: contentRef.current,
      extensions,
    });

    const view = new EditorView({
      state,
      parent: editorHostRef.current,
    });
    editorViewRef.current = view;

    const scroller = view.scrollDOM;
    const onEditorScroll = () => {
      if (syncScrollLockRef.current === 'preview') return;
      const previewEl = previewScrollRef.current;
      if (!previewEl) return;
      const maxEd = scroller.scrollHeight - scroller.clientHeight;
      const maxPr = previewEl.scrollHeight - previewEl.clientHeight;
      if (maxEd <= 0 || maxPr <= 0) return;
      syncScrollLockRef.current = 'editor';
      previewEl.scrollTop = (scroller.scrollTop / maxEd) * maxPr;
      window.requestAnimationFrame(() => {
        if (syncScrollLockRef.current === 'editor') syncScrollLockRef.current = null;
      });
    };
    scroller.addEventListener('scroll', onEditorScroll, { passive: true });

    return () => {
      scroller.removeEventListener('scroll', onEditorScroll);
      view.destroy();
      editorViewRef.current = null;
    };
  }, [loading, loadError, viewMode, langExt, canEdit, scheduleAutosave]);

  // Dynamically reconfigure theme without destroying editor state/cursor
  useEffect(() => {
    const view = editorViewRef.current;
    if (!view) return;
    view.dispatch({
      effects: themeCompartmentRef.current.reconfigure(
        isDark ? [oneDark, darkBaseSizing] : [lightThemeExtension]
      ),
    });
  }, [isDark]);

  // Dynamically reconfigure readOnly
  useEffect(() => {
    const view = editorViewRef.current;
    if (!view) return;
    view.dispatch({
      effects: readOnlyCompartmentRef.current.reconfigure(
        EditorState.readOnly.of(!canEdit)
      ),
    });
  }, [canEdit]);

  const insertSnippet = (before: string, after = '', placeholder = '') => {
    const view = editorViewRef.current;
    if (!view || !canEdit) return;
    const { from, to } = view.state.selection.main;
    const selected = view.state.sliceDoc(from, to) || placeholder;
    const replacement = `${before}${selected}${after}`;
    view.dispatch({
      changes: { from, to, insert: replacement },
      selection: {
        anchor: from + before.length,
        head: from + before.length + selected.length,
      },
    });
    view.focus();
  };

  const insertLinePrefix = (prefix: string) => {
    const view = editorViewRef.current;
    if (!view || !canEdit) return;
    const { from } = view.state.selection.main;
    const line = view.state.doc.lineAt(from);
    view.dispatch({
      changes: { from: line.from, insert: prefix },
      selection: { anchor: from + prefix.length },
    });
    view.focus();
  };

  const handleRenameSubmit = async () => {
    const trimmed = nameDraft.trim();
    if (!trimmed || trimmed === node.name) {
      setNameDraft(node.name);
      setEditingName(false);
      return;
    }
    setSavingName(true);
    try {
      const updated = await api.updateNode(node.id, { name: trimmed });
      onNodeUpdated?.(updated);
      void queryClient.invalidateQueries({ queryKey: ['nodes'] });
      toast.success('Nombre actualizado');
      setEditingName(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudo renombrar');
      setNameDraft(node.name);
      setEditingName(false);
    } finally {
      setSavingName(false);
    }
  };

  const handleExportPdf = async () => {
    if (exportingRef.current) return;
    exportingRef.current = true;
    setExportingPdf(true);
    try {
      // Save dirty changes first so exported PDF reflects latest Markdown
      if (canEdit && contentRef.current !== lastSavedContentRef.current) {
        await performSave(contentRef.current, true);
      }
      await api.convertFiles({
        node_id: node.id,
        target_format: 'pdf',
        merge_images_to_pdf: false,
        batch_output_mode: 'same_folder',
      });
      toast.success('Exportación a PDF iniciada. Revisa el centro de trabajos.');
      void queryClient.invalidateQueries({ queryKey: ['jobs'] });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error al exportar a PDF');
    } finally {
      exportingRef.current = false;
      setExportingPdf(false);
    }
  };

  const handleClose = async () => {
    if (canEdit && contentRef.current !== lastSavedContentRef.current) {
      const ok = window.confirm('Tienes cambios sin guardar. ¿Guardar antes de salir?');
      if (ok) {
        await performSave(contentRef.current, false);
      }
    }
    onClose();
  };

  const lineCount = useMemo(() => content.split('\n').length, [content]);
  const wordCount = useMemo(() => {
    const trimmed = content.trim();
    return trimmed ? trimmed.split(/\s+/).length : 0;
  }, [content]);
  const charCount = content.length;

  const handleInsertImage = () => {
    const url = window.prompt('URL de la imagen (https://...):', 'https://');
    if (!url || !url.trim() || url.trim() === 'https://') return;
    const alt = window.prompt('Texto alternativo (opcional):', 'imagen') ?? 'imagen';
    insertSnippet(`![${alt.trim()}](`, `)`, url.trim());
  };

  const handlePreviewScroll = () => {
    if (syncScrollLockRef.current === 'editor') return;
    const previewEl = previewScrollRef.current;
    const scroller = editorViewRef.current?.scrollDOM;
    if (!previewEl || !scroller) return;
    const maxPr = previewEl.scrollHeight - previewEl.clientHeight;
    const maxEd = scroller.scrollHeight - scroller.clientHeight;
    if (maxPr <= 0 || maxEd <= 0) return;
    syncScrollLockRef.current = 'preview';
    scroller.scrollTop = (previewEl.scrollTop / maxPr) * maxEd;
    window.requestAnimationFrame(() => {
      if (syncScrollLockRef.current === 'preview') syncScrollLockRef.current = null;
    });
  };

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-background text-foreground">
      {/* Header */}
      <header className="h-12 px-2 sm:px-4 border-b bg-card flex items-center justify-between gap-1 sm:gap-2 shrink-0">
        <div className="flex items-center gap-1 sm:gap-2 min-w-0 flex-1">
          <button
            type="button"
            onClick={() => void handleClose()}
            className="inline-flex items-center gap-1 px-2 sm:px-2.5 py-1.5 rounded-lg hover:bg-accent text-xs font-medium shrink-0 min-h-[36px] sm:min-h-0"
            title="Volver"
            aria-label="Volver"
          >
            <ArrowLeft className="w-4 h-4 shrink-0" />
            <span className="hidden sm:inline">Volver</span>
          </button>

          <div className="h-5 w-px bg-border shrink-0 hidden sm:block" />

          {editingName && canEdit ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void handleRenameSubmit();
              }}
              className="flex items-center gap-1 min-w-0 flex-1 max-w-sm"
            >
              <input
                autoFocus
                value={nameDraft}
                onChange={(e) => setNameDraft(e.target.value)}
                onBlur={() => void handleRenameSubmit()}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    setNameDraft(node.name);
                    setEditingName(false);
                  }
                }}
                disabled={savingName}
                className="w-full px-2 py-1 rounded-md border bg-background text-xs font-semibold focus:outline-none focus:ring-2 focus:ring-primary"
              />
            </form>
          ) : (
            <button
              type="button"
              disabled={!canEdit}
              onClick={() => canEdit && setEditingName(true)}
              className={`text-xs sm:text-sm font-semibold truncate text-left ${
                canEdit ? 'hover:bg-accent px-1.5 py-1 rounded-md cursor-text' : 'cursor-default'
              }`}
              title={canEdit ? 'Haz clic para renombrar' : node.name}
            >
              {node.name}
            </button>
          )}

          <span className="hidden md:inline-flex px-1.5 py-0.5 rounded bg-muted text-muted-foreground text-[10px] font-mono shrink-0">
            {languageLabel(node.name, node.mime_type)}
          </span>

          {/* Save status */}
          <div className="hidden sm:flex items-center ml-1 shrink-0">
            {!canEdit ? (
              <span className="px-2 py-0.5 rounded-full bg-muted text-muted-foreground text-[11px] font-medium">
                Solo lectura
              </span>
            ) : saveState === 'saving' ? (
              <span className="inline-flex items-center gap-1 text-[11px] text-amber-600 dark:text-amber-400 font-medium">
                <Loader2 className="w-3 h-3 animate-spin" />
                Guardando…
              </span>
            ) : saveState === 'dirty' ? (
              <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground font-medium">
                Cambios sin guardar
              </span>
            ) : saveState === 'error' ? (
              <span
                className="inline-flex items-center gap-1 text-[11px] text-destructive font-medium"
                title={saveError ?? undefined}
              >
                <AlertCircle className="w-3 h-3" />
                Error al guardar
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 text-[11px] text-emerald-600 dark:text-emerald-400 font-medium">
                <CheckCircle2 className="w-3 h-3" />
                Guardado
              </span>
            )}
          </div>
        </div>

        <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
          {isMarkdown && (
            <div className="inline-flex rounded-lg border p-0.5 bg-muted/50 shrink-0">
              <button
                type="button"
                onClick={() => setViewMode('edit')}
                className={`inline-flex items-center gap-1 px-2 py-1 rounded-md text-xs font-medium whitespace-nowrap ${
                  viewMode === 'edit'
                    ? 'bg-background text-foreground shadow-sm'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
                title="Editar"
                aria-label="Editar"
              >
                <Code2 className="w-3.5 h-3.5 shrink-0" />
                <span className="hidden lg:inline">Editor</span>
              </button>
              <button
                type="button"
                onClick={() => setViewMode('split')}
                className={`hidden md:inline-flex items-center gap-1 px-2 py-1 rounded-md text-xs font-medium whitespace-nowrap ${
                  viewMode === 'split'
                    ? 'bg-background text-foreground shadow-sm'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
                title="Vista dividida"
              >
                <Columns2 className="w-3.5 h-3.5 shrink-0" />
                <span className="hidden lg:inline">Dividida</span>
              </button>
              <button
                type="button"
                onClick={() => setViewMode('preview')}
                className={`inline-flex items-center gap-1 px-2 py-1 rounded-md text-xs font-medium whitespace-nowrap ${
                  viewMode === 'preview'
                    ? 'bg-background text-foreground shadow-sm'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
                title="Vista previa"
                aria-label="Vista previa"
              >
                <Eye className="w-3.5 h-3.5 shrink-0" />
                <span className="hidden lg:inline">Previa</span>
              </button>
            </div>
          )}

          {isMarkdown && converterEnabled && (
            <button
              type="button"
              onClick={() => void handleExportPdf()}
              disabled={exportingPdf || loading}
              className="hidden sm:inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-medium hover:bg-accent disabled:opacity-50"
              title="Exportar a PDF"
            >
              {exportingPdf ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <FileDown className="w-3.5 h-3.5 text-rose-500" />
              )}
              <span className="hidden md:inline">Exportar a PDF</span>
            </button>
          )}

          {canEdit && (
            <button
              type="button"
              onClick={() => void performSave(contentRef.current, false)}
              disabled={saveState === 'saving' || saveState === 'saved' || loading}
              className="inline-flex items-center gap-1.5 px-2 sm:px-2.5 py-1.5 rounded-lg bg-primary text-primary-foreground text-xs font-medium hover:opacity-95 disabled:opacity-50 shrink-0 min-h-[34px] sm:min-h-0"
              title="Guardar (Ctrl+S)"
              aria-label="Guardar"
            >
              {saveState === 'saving' ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
              ) : (
                <Save className="w-3.5 h-3.5 shrink-0" />
              )}
              <span className="hidden sm:inline">Guardar</span>
            </button>
          )}

          {onDownload && (
            <button
              type="button"
              onClick={() => onDownload(node)}
              className="p-1.5 rounded-lg border hover:bg-accent text-muted-foreground hover:text-foreground shrink-0 min-w-[34px] min-h-[34px] sm:min-w-0 sm:min-h-0 flex items-center justify-center"
              title="Descargar archivo"
              aria-label="Descargar archivo"
            >
              <Download className="w-4 h-4" />
            </button>
          )}
        </div>
      </header>

      {/* Markdown Formatting Toolbar */}
      {isMarkdown && canEdit && viewMode !== 'preview' && !loading && !loadError && (
        <div className="px-2 sm:px-3 py-1.5 border-b bg-muted/30 flex items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden touch-pan-x shrink-0">
          <button
            type="button"
            onClick={() => insertLinePrefix('# ')}
            className="p-1.5 rounded hover:bg-accent text-muted-foreground hover:text-foreground shrink-0 min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0 flex items-center justify-center"
            title="Título H1"
          >
            <Heading1 className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => insertLinePrefix('## ')}
            className="p-1.5 rounded hover:bg-accent text-muted-foreground hover:text-foreground shrink-0 min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0 flex items-center justify-center"
            title="Título H2"
          >
            <Heading2 className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => insertLinePrefix('### ')}
            className="p-1.5 rounded hover:bg-accent text-muted-foreground hover:text-foreground shrink-0 min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0 flex items-center justify-center"
            title="Título H3"
          >
            <Heading3 className="w-4 h-4" />
          </button>
          <div className="h-4 w-px bg-border mx-1 shrink-0" />
          <button
            type="button"
            onClick={() => insertSnippet('**', '**', 'negrita')}
            className="p-1.5 rounded hover:bg-accent text-muted-foreground hover:text-foreground shrink-0 min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0 flex items-center justify-center"
            title="Negrita"
          >
            <Bold className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => insertSnippet('*', '*', 'cursiva')}
            className="p-1.5 rounded hover:bg-accent text-muted-foreground hover:text-foreground shrink-0 min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0 flex items-center justify-center"
            title="Cursiva"
          >
            <Italic className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => insertLinePrefix('> ')}
            className="p-1.5 rounded hover:bg-accent text-muted-foreground hover:text-foreground shrink-0 min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0 flex items-center justify-center"
            title="Cita"
          >
            <Quote className="w-4 h-4" />
          </button>
          <div className="h-4 w-px bg-border mx-1 shrink-0" />
          <button
            type="button"
            onClick={() => insertLinePrefix('- ')}
            className="p-1.5 rounded hover:bg-accent text-muted-foreground hover:text-foreground shrink-0 min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0 flex items-center justify-center"
            title="Lista con viñetas"
          >
            <List className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => insertLinePrefix('1. ')}
            className="p-1.5 rounded hover:bg-accent text-muted-foreground hover:text-foreground shrink-0 min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0 flex items-center justify-center"
            title="Lista numerada"
          >
            <ListOrdered className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => insertLinePrefix('- [ ] ')}
            className="p-1.5 rounded hover:bg-accent text-muted-foreground hover:text-foreground shrink-0 min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0 flex items-center justify-center"
            title="Lista de tareas"
          >
            <ListChecks className="w-4 h-4" />
          </button>
          <div className="h-4 w-px bg-border mx-1 shrink-0" />
          <button
            type="button"
            onClick={() =>
              insertSnippet(
                '\n| Columna 1 | Columna 2 |\n| --- | --- |\n| Dato 1 | Dato 2 |\n',
                ''
              )
            }
            className="p-1.5 rounded hover:bg-accent text-muted-foreground hover:text-foreground shrink-0 min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0 flex items-center justify-center"
            title="Insertar tabla"
          >
            <Table className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => insertSnippet('\n```\n', '\n```\n', 'código')}
            className="p-1.5 rounded hover:bg-accent text-muted-foreground hover:text-foreground shrink-0 min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0 flex items-center justify-center"
            title="Bloque de código"
          >
            <Code2 className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={handleInsertImage}
            className="p-1.5 rounded hover:bg-accent text-muted-foreground hover:text-foreground shrink-0 min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0 flex items-center justify-center"
            title="Insertar imagen"
          >
            <ImageIcon className="w-4 h-4" />
          </button>

          <span className="ml-auto text-[11px] text-muted-foreground hidden sm:inline px-2 shrink-0 whitespace-nowrap tabular-nums">
            {wordCount} palabras · {charCount} car. · {lineCount} líneas
          </span>
        </div>
      )}

      {/* Editor Body */}
      <div className="flex-1 min-h-0 flex overflow-hidden">
        {loading ? (
          <div className="flex-1 flex items-center justify-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="w-5 h-5 animate-spin text-primary" />
            Cargando documento...
          </div>
        ) : loadError ? (
          <div className="flex-1 flex flex-col items-center justify-center gap-3 p-6 text-center">
            <AlertCircle className="w-8 h-8 text-destructive" />
            <p className="text-sm text-muted-foreground">{loadError}</p>
            {onDownload && (
              <button
                type="button"
                onClick={() => onDownload(node)}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-primary text-primary-foreground text-xs font-medium"
              >
                <Download className="w-4 h-4" />
                Descargar archivo
              </button>
            )}
          </div>
        ) : (
          <>
            {viewMode !== 'preview' && (
              <div
                ref={editorHostRef}
                className={`min-h-0 h-full overflow-hidden ${
                  isMarkdown && viewMode === 'split'
                    ? 'w-1/2 border-r border-border'
                    : 'flex-1'
                } ${isDark ? 'bg-[#282c34]' : 'bg-background'}`}
              />
            )}

            {isMarkdown && viewMode !== 'edit' && (
              <div
                ref={previewScrollRef}
                onScroll={handlePreviewScroll}
                className={`min-h-0 h-full overflow-y-auto bg-background ${
                  viewMode === 'split' ? 'w-1/2' : 'flex-1'
                }`}
              >
                <MarkdownPreview content={content} />
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
};
