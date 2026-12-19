import React, { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/api/client';
import { Dialog } from '@/components/ui/Dialog';
import type { DriveNode } from '@/types/api';

interface SaveAsTemplateModalProps {
  node: DriveNode | null;
  onOpenChange: (open: boolean) => void;
}

export const SaveAsTemplateModal: React.FC<SaveAsTemplateModalProps> = ({
  node,
  onOpenChange,
}) => {
  const queryClient = useQueryClient();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [category, setCategory] = useState('custom');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (node) {
      setName(node.name.replace(/\.[^.]+$/, ''));
      setDescription('');
      setCategory('custom');
      setSaving(false);
    }
  }, [node]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!node || !name.trim()) return;
    setSaving(true);
    try {
      await api.createTemplateFromNode(node.id, {
        name: name.trim(),
        description: description.trim() || undefined,
        category,
      });
      await queryClient.invalidateQueries({ queryKey: ['office', 'templates'] });
      toast.success('Guardado en Mis plantillas');
      onOpenChange(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'No se pudo guardar la plantilla');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open={Boolean(node)}
      onOpenChange={onOpenChange}
      title="Guardar como plantilla"
      description={
        node
          ? `Crea una plantilla reutilizable a partir de «${node.name}».`
          : undefined
      }
      maxWidthClass="max-w-md"
    >
      <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3 text-xs">
        <div>
          <label className="block font-medium text-muted-foreground mb-1">
            Nombre de la plantilla
          </label>
          <input
            type="text"
            required
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="w-full rounded-xl border bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary"
          />
        </div>
        <div>
          <label className="block font-medium text-muted-foreground mb-1">
            Descripción (opcional)
          </label>
          <input
            type="text"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Ej: Plantilla mensual con cabecera corporativa"
            className="w-full rounded-xl border bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary"
          />
        </div>
        <div>
          <label className="block font-medium text-muted-foreground mb-1">
            Categoría
          </label>
          <select
            value={category}
            onChange={(e) => setCategory(e.target.value)}
            className="w-full rounded-xl border bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary"
          >
            <option value="custom">Personal</option>
            <option value="business">Negocios</option>
            <option value="finance">Finanzas</option>
            <option value="personal">Uso diario</option>
          </select>
        </div>
        <div className="flex justify-end gap-2 pt-2">
          <button
            type="button"
            onClick={() => onOpenChange(false)}
            className="px-4 py-2 rounded-xl border text-xs font-medium hover:bg-accent"
          >
            Cancelar
          </button>
          <button
            type="submit"
            disabled={saving || !name.trim()}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-primary text-primary-foreground text-xs font-semibold hover:opacity-95 disabled:opacity-50"
          >
            {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            Guardar plantilla
          </button>
        </div>
      </form>
    </Dialog>
  );
};
