import React, { useEffect, useState } from 'react';
import { Loader2, Pencil } from 'lucide-react';
import { Dialog } from '@/components/ui/Dialog';
import type { DriveNode } from '@/types/api';

interface RenameModalProps {
  node: DriveNode | null;
  onOpenChange: (open: boolean) => void;
  onSubmit: (node: DriveNode, newName: string) => Promise<void>;
}

export const RenameModal: React.FC<RenameModalProps> = ({
  node,
  onOpenChange,
  onSubmit,
}) => {
  const [name, setName] = useState('');
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (node) setName(node.name);
  }, [node]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!node) return;
    const trimmed = name.trim();
    if (!trimmed || trimmed === node.name) {
      onOpenChange(false);
      return;
    }
    setSubmitting(true);
    try {
      await onSubmit(node, trimmed);
      onOpenChange(false);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open={Boolean(node)}
      onOpenChange={onOpenChange}
      title={node?.is_folder ? 'Renombrar carpeta' : 'Renombrar archivo'}
      maxWidthClass="max-w-md"
    >
      <form onSubmit={handleSubmit} className="space-y-4">
        <div>
          <label className="block text-xs font-medium text-muted-foreground mb-1.5">
            Nuevo nombre
          </label>
          <input
            type="text"
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={255}
            className="w-full rounded-xl border bg-background px-3.5 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-primary"
          />
        </div>
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={() => onOpenChange(false)}
            className="px-4 py-2 rounded-xl border text-sm font-medium hover:bg-accent"
          >
            Cancelar
          </button>
          <button
            type="submit"
            disabled={!name.trim() || submitting}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-primary text-primary-foreground text-sm font-medium disabled:opacity-50"
          >
            {submitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Pencil className="w-4 h-4" />}
            Guardar
          </button>
        </div>
      </form>
    </Dialog>
  );
};
