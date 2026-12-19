import React, { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  FileCode2,
  FileSpreadsheet,
  FileText,
  Loader2,
  Presentation,
} from 'lucide-react';
import { toast } from 'sonner';
import { api, ApiError } from '@/api/client';
import { useAuthStore } from '@/stores/authStore';
import { Dialog } from '@/components/ui/Dialog';
import type { DriveNode } from '@/types/api';

export type NewDocType = 'word' | 'cell' | 'slide' | 'markdown';

interface NewDocumentModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  docType: NewDocType;
  spaceId?: string;
  parentId?: string | null;
  existingNames?: string[];
  onCreated: (node: DriveNode) => void;
}

const DOC_META: Record<
  NewDocType,
  {
    title: string;
    baseName: string;
    ext: string;
    mime: string;
    placeholder: string;
    iconBg: string;
  }
> = {
  word: {
    title: 'Nuevo documento de Word',
    baseName: 'Documento sin título',
    ext: '.docx',
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    placeholder: 'Ej: Informe mensual',
    iconBg: 'bg-blue-500/12 text-blue-600 dark:text-blue-400',
  },
  cell: {
    title: 'Nueva hoja de cálculo Excel',
    baseName: 'Hoja de cálculo sin título',
    ext: '.xlsx',
    mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    placeholder: 'Ej: Presupuesto 2026',
    iconBg: 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400',
  },
  slide: {
    title: 'Nueva presentación PowerPoint',
    baseName: 'Presentación sin título',
    ext: '.pptx',
    mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    placeholder: 'Ej: Propuesta comercial',
    iconBg: 'bg-orange-500/12 text-orange-600 dark:text-orange-400',
  },
  markdown: {
    title: 'Nueva nota Markdown',
    baseName: 'Nota sin título',
    ext: '.md',
    mime: 'text/markdown',
    placeholder: 'Ej: Notas de reunión',
    iconBg: 'bg-sky-500/12 text-sky-600 dark:text-sky-400',
  },
};

export function makeCollisionSafeFilename(
  baseName: string,
  ext: string,
  existingNames: string[] = []
): string {
  const lowerExisting = new Set(existingNames.map((n) => n.toLowerCase()));
  const first = `${baseName}${ext}`;
  if (!lowerExisting.has(first.toLowerCase())) return first;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${baseName} (${i})${ext}`;
    if (!lowerExisting.has(candidate.toLowerCase())) return candidate;
  }
  return `${baseName}-${Date.now()}${ext}`;
}

export function ensureDocExtension(name: string, ext: string): string {
  const trimmed = name.trim();
  if (!trimmed) return '';
  if (trimmed.toLowerCase().endsWith(ext.toLowerCase())) return trimmed;
  return `${trimmed}${ext}`;
}

const EMPTY_NAMES: string[] = [];

export const NewDocumentModal: React.FC<NewDocumentModalProps> = ({
  open,
  onOpenChange,
  docType,
  spaceId,
  parentId = null,
  existingNames = EMPTY_NAMES,
  onCreated,
}) => {
  const queryClient = useQueryClient();
  const systemStatus = useAuthStore((s) => s.systemStatus);
  const meta = DOC_META[docType];

  const [name, setName] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const existingNamesRef = useRef(existingNames);
  existingNamesRef.current = existingNames;

  useEffect(() => {
    if (open) {
      setName(
        makeCollisionSafeFilename(
          meta.baseName,
          meta.ext,
          existingNamesRef.current
        )
      );
      setSubmitting(false);
    }
  }, [open, docType, meta.baseName, meta.ext]);

  const Icon =
    docType === 'word'
      ? FileText
      : docType === 'cell'
      ? FileSpreadsheet
      : docType === 'slide'
      ? Presentation
      : FileCode2;

  const createEmptyMarkdownFallback = async (finalFilename: string, targetSpaceId: string) => {
    const titleWithoutExt = finalFilename.replace(/\.md$/i, '');
    const initialBody = `# ${titleWithoutExt}\n\n`;
    const blob = new Blob([initialBody], { type: 'text/markdown;charset=utf-8' });
    const chunkBytes = (systemStatus?.max_upload_chunk_mb ?? 10) * 1024 * 1024;
    const session = await api.createUploadSession({
      space_id: targetSpaceId,
      parent_id: parentId ?? null,
      relative_path: '',
      filename: finalFilename,
      mime_type: 'text/markdown',
      total_size: blob.size,
      chunk_size: chunkBytes,
      conflict_strategy: 'rename',
    });
    await api.uploadChunk(session.id, 0, blob);
    return api.completeUploadSession(session.id);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!spaceId) {
      toast.error('Abre una unidad o espacio para crear el archivo.');
      return;
    }
    const finalName = ensureDocExtension(name, meta.ext);
    if (!finalName) return;

    setSubmitting(true);
    try {
      let created: DriveNode;
      if (docType === 'markdown') {
        try {
          created = await api.createOfficeDocument({
            name: finalName,
            space_id: spaceId,
            parent_id: parentId ?? null,
            doc_type: 'markdown',
          });
        } catch (err) {
          // Graceful fallback: Markdown notes ALWAYS work even when Office Suite is disabled
          if (err instanceof ApiError && err.status === 503) {
            created = await createEmptyMarkdownFallback(finalName, spaceId);
          } else {
            throw err;
          }
        }
      } else {
        created = await api.createOfficeDocument({
          name: finalName,
          space_id: spaceId,
          parent_id: parentId ?? null,
          doc_type: docType,
        });
      }

      await queryClient.invalidateQueries({ queryKey: ['nodes'] });
      await queryClient.invalidateQueries({ queryKey: ['spaces'] });
      await queryClient.invalidateQueries({ queryKey: ['auth', 'me'] });
      toast.success(`"${created.name}" creado`);
      onOpenChange(false);
      onCreated(created);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudo crear el documento');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={meta.title}
      description={`Se creará en la carpeta actual como archivo ${meta.ext}.`}
      maxWidthClass="max-w-md"
    >
      <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
        <div className="flex items-center gap-3 p-3 rounded-xl border bg-muted/30">
          <div className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${meta.iconBg}`}>
            <Icon className="w-5 h-5" />
          </div>
          <div className="flex-1 min-w-0">
            <label className="block text-[11px] font-medium text-muted-foreground mb-1">
              Nombre del archivo
            </label>
            <input
              type="text"
              required
              autoFocus
              data-autofocus="true"
              data-select-stem="true"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={meta.placeholder}
              className="w-full rounded-lg border bg-background px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-primary"
            />
          </div>
        </div>

        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={() => onOpenChange(false)}
            className="px-4 py-2 rounded-xl border text-xs font-medium hover:bg-accent"
          >
            Cancelar
          </button>
          <button
            type="submit"
            disabled={submitting || !name.trim()}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-primary text-primary-foreground text-xs font-semibold hover:opacity-95 disabled:opacity-50"
          >
            {submitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            Crear y abrir
          </button>
        </div>
      </form>
    </Dialog>
  );
};
