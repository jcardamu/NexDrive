import React, { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, DownloadCloud, FileText, Globe, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/api/client';
import { Dialog } from '@/components/ui/Dialog';

interface RemoteFetchModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  spaceId?: string | null;
  parentId?: string | null;
}

export const RemoteFetchModal: React.FC<RemoteFetchModalProps> = ({
  open,
  onOpenChange,
  spaceId,
  parentId = null,
}) => {
  const queryClient = useQueryClient();
  const [url, setUrl] = useState('');
  const [filename, setFilename] = useState('');
  const [mode, setMode] = useState<'file' | 'markdown'>('file');
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setUrl('');
    setFilename('');
    setMode('file');
    setErrorMessage(null);
  }, [open]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage(null);
    const trimmedUrl = url.trim();
    if (!trimmedUrl) return;
    if (!spaceId) {
      const msg = 'Selecciona una unidad o carpeta destino.';
      setErrorMessage(msg);
      toast.error(msg);
      return;
    }

    try {
      const parsed = new URL(trimmedUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        const msg = 'Solo se permiten URLs http:// o https://';
        setErrorMessage(msg);
        toast.error(msg);
        return;
      }
    } catch {
      const msg = 'Introduce una URL válida';
      setErrorMessage(msg);
      toast.error(msg);
      return;
    }

    let finalName = filename.trim() || null;
    if (mode === 'markdown' && finalName && !finalName.toLowerCase().endsWith('.md')) {
      finalName = `${finalName}.md`;
    } else if (mode === 'markdown' && !finalName) {
      try {
        const u = new URL(trimmedUrl);
        const slug = (u.hostname + u.pathname)
          .replace(/[^a-zA-Z0-9]+/g, '-')
          .replace(/^-|-$/g, '')
          .slice(0, 60);
        finalName = `${slug || 'pagina-web'}.md`;
      } catch {
        finalName = 'pagina-web.md';
      }
    }

    setSubmitting(true);
    try {
      await api.remoteFetchNode({
        url: trimmedUrl,
        space_id: spaceId,
        parent_id: parentId ?? null,
        filename: finalName,
      });
      toast.success(
        mode === 'markdown'
          ? 'Captura web a Markdown encolada en segundo plano'
          : 'Descarga remota encolada en segundo plano'
      );
      void queryClient.invalidateQueries({ queryKey: ['jobs'] });
      void queryClient.invalidateQueries({ queryKey: ['nodes'] });
      onOpenChange(false);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Error al iniciar la descarga remota';
      setErrorMessage(msg);
      toast.error(msg);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Descargar desde URL"
      description="Guarda un archivo remoto o captura una página web directamente en tu unidad."
      maxWidthClass="max-w-lg"
    >
      <form onSubmit={handleSubmit} className="space-y-4 text-xs">
        <div className="space-y-1.5">
          <label className="font-medium">URL de origen</label>
          <div className="relative">
            <Globe className="w-4 h-4 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="url"
              required
              data-autofocus="true"
              value={url}
              onChange={(e) => {
                setUrl(e.target.value);
                setErrorMessage(null);
              }}
              placeholder="https://ejemplo.com/documento.pdf"
              className="w-full rounded-xl border bg-background pl-9 pr-3 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-primary"
            />
          </div>
        </div>

        <div className="space-y-1.5">
          <label className="font-medium">Modo de importación</label>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => setMode('file')}
              className={`flex items-start gap-2.5 p-3 rounded-xl border text-left transition-colors ${
                mode === 'file' ? 'bg-primary/10 border-primary' : 'hover:bg-accent'
              }`}
            >
              <DownloadCloud className="w-4 h-4 text-primary shrink-0 mt-0.5" />
              <div>
                <p className="font-semibold">Descargar archivo</p>
                <p className="text-[11px] text-muted-foreground mt-0.5">
                  Guarda el archivo tal cual desde el enlace directo.
                </p>
              </div>
            </button>
            <button
              type="button"
              onClick={() => setMode('markdown')}
              className={`flex items-start gap-2.5 p-3 rounded-xl border text-left transition-colors ${
                mode === 'markdown' ? 'bg-primary/10 border-primary' : 'hover:bg-accent'
              }`}
            >
              <FileText className="w-4 h-4 text-sky-500 shrink-0 mt-0.5" />
              <div>
                <p className="font-semibold">Capturar web como Markdown</p>
                <p className="text-[11px] text-muted-foreground mt-0.5">
                  Guarda el contenido con extensión .md para leer o editar.
                </p>
              </div>
            </button>
          </div>
        </div>

        <div className="space-y-1">
          <label className="font-medium">Nombre de archivo (opcional)</label>
          <input
            type="text"
            value={filename}
            onChange={(e) => setFilename(e.target.value)}
            placeholder={mode === 'markdown' ? 'articulo.md' : 'Automático desde la URL'}
            className="w-full rounded-xl border bg-background px-3 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-primary"
          />
        </div>

        {errorMessage && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/10 text-destructive px-3 py-2 text-xs"
          >
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <span className="break-words">{errorMessage}</span>
          </div>
        )}

        <div className="flex justify-end gap-2 pt-2">
          <button
            type="button"
            onClick={() => onOpenChange(false)}
            className="px-4 py-2 rounded-xl border font-medium hover:bg-accent"
          >
            Cancelar
          </button>
          <button
            type="submit"
            disabled={submitting || !url.trim()}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-primary text-primary-foreground font-semibold hover:opacity-95 disabled:opacity-50"
          >
            {submitting ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <DownloadCloud className="w-3.5 h-3.5" />
            )}
            Importar
          </button>
        </div>
      </form>
    </Dialog>
  );
};
