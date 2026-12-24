import React, { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Check,
  Eraser,
  Loader2,
  PenTool,
  Trash2,
  Type,
  Upload,
} from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/api/client';
import { Dialog } from '@/components/ui/Dialog';

interface SignaturePadModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onInsertSignature: (dataUrl: string) => void;
}

const FONT_OPTIONS = [
  { id: 'cursive1', label: 'Elegante', font: 'italic 48px "Brush Script MT", "Segoe Script", cursive' },
  { id: 'cursive2', label: 'Clásica', font: 'italic 44px Georgia, "Times New Roman", serif' },
  { id: 'cursive3', label: 'Moderna', font: '600 42px "Trebuchet MS", sans-serif' },
];

export const SignaturePadModal: React.FC<SignaturePadModalProps> = ({
  open,
  onOpenChange,
  onInsertSignature,
}) => {
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<'draw' | 'type' | 'upload'>('draw');
  const [strokeColor, setStrokeColor] = useState('#111827');
  const [hasDrawn, setHasDrawn] = useState(false);

  const [typedText, setTypedText] = useState('');
  const [typedFont, setTypedFont] = useState(FONT_OPTIONS[0].font);
  const [uploadedDataUrl, setUploadedDataUrl] = useState<string | null>(null);

  const [saveToProfile, setSaveToProfile] = useState(true);
  const [sigName, setSigName] = useState('Mi firma');
  const [saving, setSaving] = useState(false);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const drawingRef = useRef(false);

  const signaturesQuery = useQuery({
    queryKey: ['user-signatures'],
    queryFn: () => api.listSignatures(),
    enabled: open,
  });

  useEffect(() => {
    if (!open) return;
    setHasDrawn(false);
    setUploadedDataUrl(null);
  }, [open]);

  const getPointerPos = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current!;
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / Math.max(1, rect.width);
    const scaleY = canvas.height / Math.max(1, rect.height);
    return {
      x: (e.clientX - rect.left) * scaleX,
      y: (e.clientY - rect.top) * scaleY,
    };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    canvas.setPointerCapture(e.pointerId);
    drawingRef.current = true;
    const { x, y } = getPointerPos(e);
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.strokeStyle = strokeColor;
    ctx.lineWidth = 3;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawingRef.current || !canvasRef.current) return;
    const ctx = canvasRef.current.getContext('2d');
    if (!ctx) return;
    const { x, y } = getPointerPos(e);
    ctx.lineTo(x, y);
    ctx.stroke();
    setHasDrawn(true);
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawingRef.current || !canvasRef.current) return;
    drawingRef.current = false;
    try {
      canvasRef.current.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
  };

  const clearDrawPad = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    ctx?.clearRect(0, 0, canvas.width, canvas.height);
    setHasDrawn(false);
  };

  const renderTypedToDataUrl = (): string | null => {
    if (!typedText.trim()) return null;
    const c = document.createElement('canvas');
    c.width = 520;
    c.height = 140;
    const g = c.getContext('2d');
    if (!g) return null;
    g.clearRect(0, 0, c.width, c.height);
    g.fillStyle = strokeColor;
    g.font = typedFont;
    g.textBaseline = 'middle';
    g.textAlign = 'center';
    g.fillText(typedText.trim(), c.width / 2, c.height / 2);
    return c.toDataURL('image/png');
  };

  const handleUploadFile = (file: File | null) => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const maxW = 520;
        const scale = img.width > maxW ? maxW / img.width : 1;
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(img.width * scale));
        c.height = Math.max(1, Math.round(img.height * scale));
        const g = c.getContext('2d');
        g?.drawImage(img, 0, 0, c.width, c.height);
        setUploadedDataUrl(c.toDataURL('image/png'));
      };
      img.src = String(reader.result);
    };
    reader.readAsDataURL(file);
  };

  const buildCurrentDataUrl = (): string | null => {
    if (tab === 'draw') {
      if (!hasDrawn || !canvasRef.current) return null;
      return canvasRef.current.toDataURL('image/png');
    }
    if (tab === 'type') {
      return renderTypedToDataUrl();
    }
    return uploadedDataUrl;
  };

  const handleConfirm = async () => {
    const dataUrl = buildCurrentDataUrl();
    if (!dataUrl) {
      toast.info('Crea o selecciona una firma primero');
      return;
    }
    if (saveToProfile) {
      setSaving(true);
      try {
        await api.createSignature({
          name: sigName.trim() || 'Mi firma',
          data_url: dataUrl,
        });
        void queryClient.invalidateQueries({ queryKey: ['user-signatures'] });
        toast.success('Firma guardada en tu perfil');
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'No se pudo guardar la firma');
      } finally {
        setSaving(false);
      }
    }
    onInsertSignature(dataUrl);
    onOpenChange(false);
  };

  const handleDeleteSaved = async (id: string) => {
    try {
      await api.deleteSignature(id);
      void queryClient.invalidateQueries({ queryKey: ['user-signatures'] });
      toast.success('Firma eliminada');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error eliminando firma');
    }
  };

  const savedSignatures = signaturesQuery.data?.items ?? [];

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Firmar documento"
      description="Dibuja, escribe o sube tu firma y guárdala para reutilizarla."
      maxWidthClass="w-full max-w-[calc(100vw-1rem)] sm:max-w-2xl max-h-[90dvh] overflow-y-auto"
    >
      <div className="space-y-4 text-xs">
        {/* Saved Signatures */}
        {savedSignatures.length > 0 && (
          <div className="space-y-2">
            <span className="font-semibold text-[11px] uppercase tracking-wider text-muted-foreground">
              Firmas guardadas (clic para insertar)
            </span>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
              {savedSignatures.map((sig) => (
                <div
                  key={sig.id}
                  className="group relative rounded-xl border bg-white dark:bg-neutral-900 p-2 flex flex-col items-center gap-1 hover:border-primary cursor-pointer transition-colors"
                  onClick={() => {
                    onInsertSignature(sig.data_url);
                    onOpenChange(false);
                  }}
                >
                  <img
                    src={sig.data_url}
                    alt={sig.name}
                    className="h-12 w-full object-contain bg-white rounded"
                  />
                  <span className="text-[11px] font-medium truncate w-full text-center">
                    {sig.name}
                  </span>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleDeleteSaved(sig.id);
                    }}
                    className="absolute top-1.5 right-1.5 p-1 rounded-md bg-background/80 text-destructive opacity-100 sm:opacity-0 sm:group-hover:opacity-100 hover:bg-destructive hover:text-destructive-foreground transition-opacity"
                    title="Eliminar firma"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Mode Tabs */}
        <div className="grid grid-cols-3 gap-1.5 p-1 rounded-xl bg-muted">
          <button
            type="button"
            onClick={() => setTab('draw')}
            className={`py-2 rounded-lg font-medium flex items-center justify-center gap-1.5 ${
              tab === 'draw' ? 'bg-background shadow-xs text-foreground' : 'text-muted-foreground'
            }`}
          >
            <PenTool className="w-3.5 h-3.5" /> Dibujar
          </button>
          <button
            type="button"
            onClick={() => setTab('type')}
            className={`py-2 rounded-lg font-medium flex items-center justify-center gap-1.5 ${
              tab === 'type' ? 'bg-background shadow-xs text-foreground' : 'text-muted-foreground'
            }`}
          >
            <Type className="w-3.5 h-3.5" /> Escribir
          </button>
          <button
            type="button"
            onClick={() => setTab('upload')}
            className={`py-2 rounded-lg font-medium flex items-center justify-center gap-1.5 ${
              tab === 'upload' ? 'bg-background shadow-xs text-foreground' : 'text-muted-foreground'
            }`}
          >
            <Upload className="w-3.5 h-3.5" /> Subir PNG
          </button>
        </div>

        {/* Color Selector for Draw/Type */}
        {tab !== 'upload' && (
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <span className="text-muted-foreground">Tinta:</span>
              {['#111827', '#1d4ed8', '#dc2626'].map((color) => (
                <button
                  key={color}
                  type="button"
                  onClick={() => setStrokeColor(color)}
                  className={`w-5 h-5 rounded-full border-2 ${
                    strokeColor === color ? 'border-primary scale-110' : 'border-transparent'
                  }`}
                  style={{ backgroundColor: color }}
                />
              ))}
            </div>
            {tab === 'draw' && (
              <button
                type="button"
                onClick={clearDrawPad}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border hover:bg-accent"
              >
                <Eraser className="w-3.5 h-3.5" /> Limpiar
              </button>
            )}
          </div>
        )}

        {/* Tab Body */}
        {tab === 'draw' && (
          <div className="rounded-xl border bg-white overflow-hidden touch-none">
            <canvas
              ref={canvasRef}
              width={600}
              height={180}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerUp}
              className="w-full h-44 cursor-crosshair block touch-none"
            />
          </div>
        )}

        {tab === 'type' && (
          <div className="space-y-3">
            <input
              type="text"
              value={typedText}
              onChange={(e) => setTypedText(e.target.value)}
              placeholder="Escribe tu nombre completo..."
              className="w-full rounded-xl border bg-background px-3 py-2 text-sm"
            />
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              {FONT_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setTypedFont(opt.font)}
                  className={`p-3 rounded-xl border bg-white text-center truncate ${
                    typedFont === opt.font ? 'ring-2 ring-primary border-primary' : ''
                  }`}
                  style={{ font: opt.font, fontSize: '20px', color: strokeColor }}
                >
                  {typedText.trim() || opt.label}
                </button>
              ))}
            </div>
          </div>
        )}

        {tab === 'upload' && (
          <div className="space-y-3">
            <label className="flex flex-col items-center justify-center gap-2 border-2 border-dashed rounded-xl p-6 cursor-pointer hover:bg-accent/30">
              <Upload className="w-6 h-6 text-muted-foreground" />
              <span>Seleccionar PNG o SVG transparente</span>
              <input
                type="file"
                accept="image/png,image/svg+xml,image/webp"
                className="hidden"
                onChange={(e) => handleUploadFile(e.target.files?.[0] ?? null)}
              />
            </label>
            {uploadedDataUrl && (
              <div className="p-3 rounded-xl border bg-white flex justify-center">
                <img src={uploadedDataUrl} alt="Firma subida" className="max-h-24 object-contain" />
              </div>
            )}
          </div>
        )}

        {/* Save toggle & Action */}
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pt-2 border-t">
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={saveToProfile}
                onChange={(e) => setSaveToProfile(e.target.checked)}
                className="rounded border"
              />
              <span>Guardar en mi perfil</span>
            </label>
            {saveToProfile && (
              <input
                type="text"
                value={sigName}
                onChange={(e) => setSigName(e.target.value)}
                placeholder="Nombre de firma"
                className="w-full sm:w-36 rounded-lg border bg-background px-2 py-1.5 sm:py-1 text-xs"
              />
            )}
          </div>

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => onOpenChange(false)}
              className="px-4 py-2 rounded-xl border font-medium hover:bg-accent"
            >
              Cancelar
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleConfirm()}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-primary text-primary-foreground font-semibold hover:opacity-95 disabled:opacity-50"
            >
              {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
              Insertar firma
            </button>
          </div>
        </div>
      </div>
    </Dialog>
  );
};
