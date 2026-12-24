import React, { useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  FileSpreadsheet,
  FileText,
  Loader2,
  Presentation,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/api/client';
import { formatBytes } from '@/lib/format';
import { Dialog } from '@/components/ui/Dialog';
import {
  ensureDocExtension,
  makeCollisionSafeFilename,
} from '@/components/modals/NewDocumentModal';
import type { DriveNode, OfficeTemplate } from '@/types/api';

type GalleryTab = 'all' | 'word' | 'cell' | 'slide' | 'custom';

interface TemplateGalleryModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  spaceId?: string;
  parentId?: string | null;
  existingNames?: string[];
  onCreated: (node: DriveNode) => void;
}

const TABS: { id: GalleryTab; label: string }[] = [
  { id: 'all', label: 'Todas' },
  { id: 'word', label: 'Documentos' },
  { id: 'cell', label: 'Hojas de cálculo' },
  { id: 'slide', label: 'Presentaciones' },
  { id: 'custom', label: 'Mis plantillas' },
];

const EMPTY_NAMES: string[] = [];

export const TemplateGalleryModal: React.FC<TemplateGalleryModalProps> = ({
  open,
  onOpenChange,
  spaceId,
  parentId = null,
  existingNames = EMPTY_NAMES,
  onCreated,
}) => {
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<GalleryTab>('all');
  const [selected, setSelected] = useState<OfficeTemplate | null>(null);
  const [filename, setFilename] = useState('');
  const [creating, setCreating] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const templatesQuery = useQuery({
    queryKey: ['office', 'templates'],
    queryFn: () => api.listOfficeTemplates(),
    enabled: open,
  });

  const builtin = templatesQuery.data?.builtin ?? [];
  const custom = templatesQuery.data?.custom ?? [];
  const allTemplates = useMemo(() => [...builtin, ...custom], [builtin, custom]);

  const filtered = useMemo(() => {
    if (tab === 'all') return allTemplates;
    if (tab === 'custom') return custom;
    return allTemplates.filter((t) => t.doc_type === tab);
  }, [tab, allTemplates, custom]);

  useEffect(() => {
    if (!open) {
      setSelected(null);
      setFilename('');
      return;
    }
  }, [open]);

  const selectTemplate = (tpl: OfficeTemplate) => {
    setSelected(tpl);
    const cleanBase = tpl.name.replace(/\.[^.]+$/, '');
    setFilename(makeCollisionSafeFilename(cleanBase, `.${tpl.extension}`, existingNames));
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selected || !spaceId) return;
    const finalName = ensureDocExtension(filename, `.${selected.extension}`);
    if (!finalName) return;

    setCreating(true);
    try {
      const created = await api.createOfficeDocument({
        name: finalName,
        space_id: spaceId,
        parent_id: parentId ?? null,
        template_id: selected.id,
        doc_type: selected.doc_type,
      });
      await queryClient.invalidateQueries({ queryKey: ['nodes'] });
      await queryClient.invalidateQueries({ queryKey: ['spaces'] });
      await queryClient.invalidateQueries({ queryKey: ['auth', 'me'] });
      toast.success(`"${created.name}" creado desde plantilla`);
      onOpenChange(false);
      onCreated(created);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error al crear desde plantilla');
    } finally {
      setCreating(false);
    }
  };

  const handleDeleteCustom = async (tpl: OfficeTemplate, e: React.MouseEvent) => {
    e.stopPropagation();
    if (!window.confirm(`¿Eliminar la plantilla "${tpl.name}"?`)) return;
    setDeletingId(tpl.id);
    try {
      await api.deleteOfficeTemplate(tpl.id);
      if (selected?.id === tpl.id) {
        setSelected(null);
        setFilename('');
      }
      await queryClient.invalidateQueries({ queryKey: ['office', 'templates'] });
      toast.success('Plantilla eliminada');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudo eliminar la plantilla');
    } finally {
      setDeletingId(null);
    }
  };

  const renderCardIcon = (tpl: OfficeTemplate) => {
    if (tpl.doc_type === 'cell') {
      return (
        <div className="w-10 h-10 rounded-xl bg-emerald-500/12 text-emerald-600 dark:text-emerald-400 flex items-center justify-center shrink-0">
          <FileSpreadsheet className="w-5 h-5" />
        </div>
      );
    }
    if (tpl.doc_type === 'slide') {
      return (
        <div className="w-10 h-10 rounded-xl bg-orange-500/12 text-orange-600 dark:text-orange-400 flex items-center justify-center shrink-0">
          <Presentation className="w-5 h-5" />
        </div>
      );
    }
    return (
      <div className="w-10 h-10 rounded-xl bg-blue-500/12 text-blue-600 dark:text-blue-400 flex items-center justify-center shrink-0">
        <FileText className="w-5 h-5" />
      </div>
    );
  };

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Crear desde plantilla"
      description="Elige una plantilla prediseñada en español o una de tus plantillas guardadas."
      maxWidthClass="w-full max-w-[calc(100vw-1rem)] sm:max-w-4xl max-h-[90dvh] overflow-y-auto"
    >
      <div className="space-y-4">
        {/* Category Tabs */}
        <div className="flex gap-1.5 border-b pb-3 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden touch-pan-x sm:flex-wrap">
          {TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setTab(t.id)}
              className={`px-3 py-1.5 rounded-xl text-xs font-medium transition-colors shrink-0 whitespace-nowrap ${
                tab === t.id
                  ? 'bg-primary text-primary-foreground shadow-sm'
                  : 'text-muted-foreground hover:bg-accent hover:text-foreground'
              }`}
            >
              {t.label}
              {t.id === 'custom' && custom.length > 0 && (
                <span className="ml-1.5 px-1.5 py-0.5 rounded-full bg-background/20 text-[10px]">
                  {custom.length}
                </span>
              )}
            </button>
          ))}
        </div>

        {/* Templates Grid */}
        <div className="min-h-[240px] max-h-[50vh] overflow-y-auto pr-1">
          {templatesQuery.isLoading ? (
            <div className="h-56 flex items-center justify-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="w-5 h-5 animate-spin text-primary" />
              Cargando plantillas...
            </div>
          ) : filtered.length === 0 ? (
            <div className="h-56 flex flex-col items-center justify-center gap-2 text-center text-muted-foreground">
              <Sparkles className="w-8 h-8 opacity-50" />
              <p className="text-sm font-medium text-foreground">
                {tab === 'custom'
                  ? 'Aún no tienes plantillas personalizadas'
                  : 'No hay plantillas en esta categoría'}
              </p>
              {tab === 'custom' && (
                <p className="text-xs max-w-sm">
                  Haz clic derecho sobre cualquier archivo .docx, .xlsx o .pptx y elige «Guardar como plantilla».
                </p>
              )}
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              {filtered.map((tpl) => {
                const isSelected = selected?.id === tpl.id;
                return (
                  <div
                    key={tpl.id}
                    role="button"
                    tabIndex={0}
                    onClick={() => selectTemplate(tpl)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        selectTemplate(tpl);
                      }
                    }}
                    className={`group relative rounded-2xl border p-4 text-left transition-all cursor-pointer ${
                      isSelected
                        ? 'border-primary ring-2 ring-primary/30 bg-primary/5 shadow-sm'
                        : 'bg-card hover:border-primary/40 hover:shadow-md'
                    }`}
                  >
                    <div className="flex items-start gap-3">
                      {renderCardIcon(tpl)}
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-2">
                          <p className="text-sm font-semibold truncate">{tpl.name}</p>
                          {tpl.source === 'custom' && (
                            <button
                              type="button"
                              onClick={(e) => void handleDeleteCustom(tpl, e)}
                              disabled={deletingId === tpl.id}
                              className="p-1 rounded-lg opacity-100 sm:opacity-0 sm:group-hover:opacity-100 hover:bg-destructive/15 text-muted-foreground hover:text-destructive transition-all"
                              title="Eliminar plantilla"
                            >
                              {deletingId === tpl.id ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              ) : (
                                <Trash2 className="w-3.5 h-3.5" />
                              )}
                            </button>
                          )}
                        </div>
                        <p className="text-[11px] text-muted-foreground line-clamp-2 mt-1">
                          {tpl.description || 'Plantilla lista para editar'}
                        </p>
                      </div>
                    </div>

                    <div className="flex items-center justify-between mt-3 pt-2.5 border-t text-[10px] text-muted-foreground">
                      <span className="font-mono uppercase font-semibold">
                        .{tpl.extension}
                      </span>
                      <div className="flex items-center gap-2">
                        {tpl.size_bytes ? <span>{formatBytes(tpl.size_bytes)}</span> : null}
                        <span
                          className={`px-1.5 py-0.5 rounded-full font-medium ${
                            tpl.source === 'custom'
                              ? 'bg-violet-500/15 text-violet-600 dark:text-violet-400'
                              : 'bg-muted text-muted-foreground'
                          }`}
                        >
                          {tpl.source === 'custom' ? 'Personal' : 'Incluida'}
                        </span>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Footer creation form */}
        <form
          onSubmit={(e) => void handleCreate(e)}
          className="pt-3 border-t flex flex-col sm:flex-row items-stretch sm:items-center gap-3"
        >
          <div className="flex-1">
            <input
              type="text"
              value={filename}
              onChange={(e) => setFilename(e.target.value)}
              disabled={!selected}
              placeholder={
                selected
                  ? 'Nombre del nuevo documento...'
                  : 'Selecciona una plantilla arriba para continuar'
              }
              className="w-full rounded-xl border bg-background px-3 py-2 text-xs sm:text-sm disabled:opacity-60 focus:outline-none focus:ring-2 focus:ring-primary"
            />
          </div>
          <div className="flex justify-end gap-2 shrink-0">
            <button
              type="button"
              onClick={() => onOpenChange(false)}
              className="px-4 py-2 rounded-xl border text-xs font-medium hover:bg-accent"
            >
              Cancelar
            </button>
            <button
              type="submit"
              disabled={!selected || !filename.trim() || creating}
              className="inline-flex items-center justify-center gap-2 px-4 py-2 rounded-xl bg-primary text-primary-foreground text-xs font-semibold hover:opacity-95 disabled:opacity-50"
            >
              {creating && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              Usar plantilla
            </button>
          </div>
        </form>
      </div>
    </Dialog>
  );
};
