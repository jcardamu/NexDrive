import React, { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Droplets,
  Eye,
  EyeOff,
  FileDown,
  Hash,
  KeyRound,
  Loader2,
  Lock,
  ScanText,
  Scissors,
  Unlock,
} from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/api/client';
import { Dialog } from '@/components/ui/Dialog';
import type { DriveNode, PdfSaveMode } from '@/types/api';

export type PdfToolTab =
  | 'compress'
  | 'protect'
  | 'unlock'
  | 'watermark'
  | 'page_numbers'
  | 'extract'
  | 'ocr';

interface PdfToolsModalProps {
  node: DriveNode | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialTab?: PdfToolTab;
  canEdit?: boolean;
}

export const PdfToolsModal: React.FC<PdfToolsModalProps> = ({
  node,
  open,
  onOpenChange,
  initialTab = 'compress',
  canEdit = true,
}) => {
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<PdfToolTab>(initialTab);
  const [saveMode, setSaveMode] = useState<PdfSaveMode>('copy');
  const [outputName, setOutputName] = useState('');
  const [submitting, setSubmitting] = useState(false);

  // Compress
  const [compressLevel, setCompressLevel] = useState<'low' | 'medium' | 'high'>('medium');

  // Protect / Unlock
  const [userPassword, setUserPassword] = useState('');
  const [ownerPassword, setOwnerPassword] = useState('');
  const [unlockPassword, setUnlockPassword] = useState('');
  const [showUserPw, setShowUserPw] = useState(false);
  const [showOwnerPw, setShowOwnerPw] = useState(false);
  const [showUnlockPw, setShowUnlockPw] = useState(false);

  // Watermark
  const [wmText, setWmText] = useState('CONFIDENCIAL');
  const [wmAngle, setWmAngle] = useState(45);
  const [wmOpacity, setWmOpacity] = useState(0.3);
  const [wmFontSize, setWmFontSize] = useState(48);
  const [wmColor, setWmColor] = useState('#64748b');
  const [wmPageRange, setWmPageRange] = useState('');

  // Page numbers
  const [pnPosition, setPnPosition] = useState<
    'top_left' | 'top_center' | 'top_right' | 'bottom_left' | 'bottom_center' | 'bottom_right'
  >('bottom_center');
  const [pnFormat, setPnFormat] = useState('Página %d');
  const [pnStart, setPnStart] = useState(1);
  const [pnFontSize, setPnFontSize] = useState(11);

  // Extract
  const [extractRange, setExtractRange] = useState('1');

  // OCR
  const [ocrLanguages, setOcrLanguages] = useState('spa+eng');

  const formatsQuery = useQuery({
    queryKey: ['convert-formats'],
    queryFn: () => api.getConvertFormats(),
    staleTime: 60_000,
    enabled: open,
  });

  const ocrEnabled = Boolean(formatsQuery.data?.ocr_enabled);

  const defaultSaveModeFor = (t: PdfToolTab): PdfSaveMode =>
    canEdit && (t === 'protect' || t === 'unlock') ? 'new_version' : 'copy';

  useEffect(() => {
    if (!open) return;
    setTab(initialTab);
    setSaveMode(canEdit && (initialTab === 'protect' || initialTab === 'unlock') ? 'new_version' : 'copy');
    setOutputName('');
    setUserPassword('');
    setOwnerPassword('');
    setUnlockPassword('');
    setShowUserPw(false);
    setShowOwnerPw(false);
    setShowUnlockPw(false);
  }, [open, initialTab, node?.id, canEdit]);

  if (!node) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    const effectiveSaveMode: PdfSaveMode = canEdit ? saveMode : 'copy';
    const cleanOut = effectiveSaveMode === 'new_version' ? null : outputName.trim() || null;

    try {
      if (tab === 'compress') {
        await api.pdfCompress({
          node_id: node.id,
          level: compressLevel,
          save_mode: effectiveSaveMode,
          output_name: cleanOut,
        });
        toast.success('Compresión de PDF encolada');
      } else if (tab === 'protect') {
        await api.pdfProtect({
          node_id: node.id,
          user_password: userPassword,
          owner_password: ownerPassword.trim() || null,
          save_mode: effectiveSaveMode,
          output_name: cleanOut,
        });
        toast.success('Protección AES-256 encolada');
      } else if (tab === 'unlock') {
        await api.pdfUnlock({
          node_id: node.id,
          password: unlockPassword,
          save_mode: effectiveSaveMode,
          output_name: cleanOut,
        });
        toast.success('Desbloqueo de PDF encolado');
      } else if (tab === 'watermark') {
        await api.pdfWatermark({
          node_id: node.id,
          text: wmText,
          angle: wmAngle,
          opacity: wmOpacity,
          font_size: wmFontSize,
          color: wmColor,
          page_range: wmPageRange.trim() || null,
          save_mode: effectiveSaveMode,
          output_name: cleanOut,
        });
        toast.success('Marca de agua encolada');
      } else if (tab === 'page_numbers') {
        await api.pdfPageNumbers({
          node_id: node.id,
          position: pnPosition,
          format: pnFormat.trim() || null,
          start_number: pnStart,
          font_size: pnFontSize,
          save_mode: effectiveSaveMode,
          output_name: cleanOut,
        });
        toast.success('Numeración de páginas encolada');
      } else if (tab === 'extract') {
        await api.pdfExtract({
          node_id: node.id,
          page_range: extractRange.trim(),
          output_name: cleanOut,
        });
        toast.success('Extracción de páginas encolada');
      } else if (tab === 'ocr') {
        if (!ocrEnabled) {
          toast.error('OCR no está habilitado en el servidor');
          return;
        }
        await api.pdfOcr({
          node_id: node.id,
          languages: ocrLanguages.trim() || null,
          save_mode: effectiveSaveMode,
          output_name: cleanOut,
        });
        toast.success('Reconocimiento OCR encolado');
      }
      void queryClient.invalidateQueries({ queryKey: ['jobs'] });
      onOpenChange(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error ejecutando herramienta PDF');
    } finally {
      setSubmitting(false);
    }
  };

  const tabs: Array<{ id: PdfToolTab; label: string; icon: React.ReactNode }> = [
    { id: 'compress', label: 'Comprimir', icon: <FileDown className="w-3.5 h-3.5" /> },
    { id: 'protect', label: 'Proteger', icon: <Lock className="w-3.5 h-3.5" /> },
    { id: 'unlock', label: 'Desbloquear', icon: <Unlock className="w-3.5 h-3.5" /> },
    { id: 'watermark', label: 'Marca agua', icon: <Droplets className="w-3.5 h-3.5" /> },
    { id: 'page_numbers', label: 'Numerar', icon: <Hash className="w-3.5 h-3.5" /> },
    { id: 'extract', label: 'Extraer', icon: <Scissors className="w-3.5 h-3.5" /> },
    { id: 'ocr', label: 'OCR', icon: <ScanText className="w-3.5 h-3.5" /> },
  ];

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Herramientas PDF — ${node.name}`}
      description="Procesamiento pesado en segundo plano con progreso en tiempo real."
      maxWidthClass="w-full max-w-[calc(100vw-1rem)] sm:max-w-2xl max-h-[90dvh] overflow-y-auto"
    >
      <div className="space-y-4 text-xs">
        <div className="flex gap-1.5 pb-2 border-b overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden touch-pan-x sm:flex-wrap">
          {tabs.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => {
                setTab(t.id);
                setSaveMode(defaultSaveModeFor(t.id));
              }}
              title={
                t.id === 'ocr' && !ocrEnabled
                  ? 'Desactivado en el servidor (activa ENABLE_OCR=true con Tesseract)'
                  : undefined
              }
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border font-medium transition-colors shrink-0 whitespace-nowrap ${
                tab === t.id
                  ? 'bg-primary text-primary-foreground border-primary'
                  : 'hover:bg-accent'
              }`}
            >
              {t.icon}
              {t.label}
              {t.id === 'ocr' && !ocrEnabled && (
                <span className="text-[10px] px-1.5 py-0.5 rounded bg-muted text-muted-foreground font-medium">
                  inactivo
                </span>
              )}
            </button>
          ))}
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          {tab === 'compress' && (
            <div className="space-y-2">
              <label className="font-medium">Nivel de compresión</label>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                {(
                  [
                    { id: 'low', title: 'Baja', desc: 'Alta calidad (300 dpi)' },
                    { id: 'medium', title: 'Media', desc: 'Equilibrada (150 dpi)' },
                    { id: 'high', title: 'Máxima', desc: 'Tamaño mínimo (72 dpi)' },
                  ] as const
                ).map((lvl) => (
                  <button
                    key={lvl.id}
                    type="button"
                    onClick={() => setCompressLevel(lvl.id)}
                    className={`p-3 rounded-xl border text-left transition-colors ${
                      compressLevel === lvl.id
                        ? 'bg-primary/10 border-primary'
                        : 'hover:bg-accent'
                    }`}
                  >
                    <p className="font-semibold">{lvl.title}</p>
                    <p className="text-[11px] text-muted-foreground mt-0.5">{lvl.desc}</p>
                  </button>
                ))}
              </div>
            </div>
          )}

          {tab === 'protect' && (
            <div className="space-y-3">
              <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/20 flex items-center gap-2 text-amber-700 dark:text-amber-300">
                <KeyRound className="w-4 h-4 shrink-0" />
                <span>Cifrado fuerte AES-256 mediante qpdf.</span>
              </div>
              <div className="space-y-1">
                <label className="font-medium">Contraseña de apertura (usuario)</label>
                <div className="relative">
                  <input
                    type={showUserPw ? 'text' : 'password'}
                    name="pdf_protect_user_pw"
                    autoComplete="new-password"
                    data-1p-ignore="true"
                    data-lpignore="true"
                    required
                    value={userPassword}
                    onChange={(e) => setUserPassword(e.target.value)}
                    className="w-full rounded-xl border bg-background px-3 py-2 pr-9"
                  />
                  <button
                    type="button"
                    onClick={() => setShowUserPw((v) => !v)}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                    title={showUserPw ? 'Ocultar contraseña' : 'Mostrar contraseña'}
                  >
                    {showUserPw ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>
              <div className="space-y-1">
                <label className="font-medium">Contraseña de propietario (opcional)</label>
                <div className="relative">
                  <input
                    type={showOwnerPw ? 'text' : 'password'}
                    name="pdf_protect_owner_pw"
                    autoComplete="new-password"
                    data-1p-ignore="true"
                    data-lpignore="true"
                    value={ownerPassword}
                    onChange={(e) => setOwnerPassword(e.target.value)}
                    placeholder="Igual a la contraseña de apertura si se omite"
                    className="w-full rounded-xl border bg-background px-3 py-2 pr-9"
                  />
                  <button
                    type="button"
                    onClick={() => setShowOwnerPw((v) => !v)}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                    title={showOwnerPw ? 'Ocultar contraseña' : 'Mostrar contraseña'}
                  >
                    {showOwnerPw ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>
            </div>
          )}

          {tab === 'unlock' && (
            <div className="space-y-1">
              <label className="font-medium">Contraseña actual del PDF</label>
              <div className="relative">
                <input
                  type={showUnlockPw ? 'text' : 'password'}
                  name="pdf_unlock_pw"
                  autoComplete="off"
                  data-1p-ignore="true"
                  data-lpignore="true"
                  required
                  value={unlockPassword}
                  onChange={(e) => setUnlockPassword(e.target.value)}
                  className="w-full rounded-xl border bg-background px-3 py-2 pr-9"
                />
                <button
                  type="button"
                  onClick={() => setShowUnlockPw((v) => !v)}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                  title={showUnlockPw ? 'Ocultar contraseña' : 'Mostrar contraseña'}
                >
                  {showUnlockPw ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
            </div>
          )}

          {tab === 'watermark' && (
            <div className="space-y-3">
              <div className="space-y-1">
                <label className="font-medium">Texto de la marca de agua</label>
                <input
                  type="text"
                  required
                  value={wmText}
                  onChange={(e) => setWmText(e.target.value)}
                  className="w-full rounded-xl border bg-background px-3 py-2"
                />
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                <div>
                  <label className="text-[11px] text-muted-foreground">Ángulo (°)</label>
                  <input
                    type="number"
                    min={-180}
                    max={180}
                    value={wmAngle}
                    onChange={(e) => setWmAngle(Number(e.target.value))}
                    className="w-full mt-0.5 rounded-lg border bg-background px-2.5 py-1.5"
                  />
                </div>
                <div>
                  <label className="text-[11px] text-muted-foreground">Opacidad</label>
                  <input
                    type="number"
                    min={0.05}
                    max={1}
                    step={0.05}
                    value={wmOpacity}
                    onChange={(e) => setWmOpacity(Number(e.target.value))}
                    className="w-full mt-0.5 rounded-lg border bg-background px-2.5 py-1.5"
                  />
                </div>
                <div>
                  <label className="text-[11px] text-muted-foreground">Tamaño fuente</label>
                  <input
                    type="number"
                    min={6}
                    max={200}
                    value={wmFontSize}
                    onChange={(e) => setWmFontSize(Number(e.target.value))}
                    className="w-full mt-0.5 rounded-lg border bg-background px-2.5 py-1.5"
                  />
                </div>
                <div>
                  <label className="text-[11px] text-muted-foreground">Color</label>
                  <input
                    type="color"
                    value={wmColor}
                    onChange={(e) => setWmColor(e.target.value)}
                    className="w-full mt-0.5 h-8 rounded-lg border bg-background px-1 py-0.5"
                  />
                </div>
              </div>
              <div className="space-y-1">
                <label className="text-[11px] text-muted-foreground">
                  Páginas (opcional, ej: 1-3, 5)
                </label>
                <input
                  type="text"
                  value={wmPageRange}
                  onChange={(e) => setWmPageRange(e.target.value)}
                  placeholder="Todas las páginas"
                  className="w-full rounded-xl border bg-background px-3 py-2"
                />
              </div>
            </div>
          )}

          {tab === 'page_numbers' && (
            <div className="space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <div>
                  <label className="text-[11px] text-muted-foreground">Posición</label>
                  <select
                    value={pnPosition}
                    onChange={(e) =>
                      setPnPosition(
                        e.target.value as
                          | 'top_left'
                          | 'top_center'
                          | 'top_right'
                          | 'bottom_left'
                          | 'bottom_center'
                          | 'bottom_right'
                      )
                    }
                    className="w-full mt-0.5 rounded-lg border bg-background px-2.5 py-1.5"
                  >
                    <option value="top_left">Superior izquierda</option>
                    <option value="top_center">Superior centro</option>
                    <option value="top_right">Superior derecha</option>
                    <option value="bottom_left">Inferior izquierda</option>
                    <option value="bottom_center">Inferior centro</option>
                    <option value="bottom_right">Inferior derecha</option>
                  </select>
                </div>
                <div>
                  <label className="text-[11px] text-muted-foreground">Formato</label>
                  <input
                    type="text"
                    value={pnFormat}
                    onChange={(e) => setPnFormat(e.target.value)}
                    placeholder="Página %d"
                    className="w-full mt-0.5 rounded-lg border bg-background px-2.5 py-1.5"
                  />
                </div>
                <div>
                  <label className="text-[11px] text-muted-foreground">Número inicial</label>
                  <input
                    type="number"
                    min={1}
                    value={pnStart}
                    onChange={(e) => setPnStart(Number(e.target.value) || 1)}
                    className="w-full mt-0.5 rounded-lg border bg-background px-2.5 py-1.5"
                  />
                </div>
                <div>
                  <label className="text-[11px] text-muted-foreground">Tamaño fuente</label>
                  <input
                    type="number"
                    min={6}
                    max={72}
                    value={pnFontSize}
                    onChange={(e) => setPnFontSize(Number(e.target.value) || 11)}
                    className="w-full mt-0.5 rounded-lg border bg-background px-2.5 py-1.5"
                  />
                </div>
              </div>
            </div>
          )}

          {tab === 'extract' && (
            <div className="space-y-1">
              <label className="font-medium">Rango de páginas a extraer</label>
              <input
                type="text"
                required
                value={extractRange}
                onChange={(e) => setExtractRange(e.target.value)}
                placeholder="Ej: 1, 3-5"
                className="w-full rounded-xl border bg-background px-3 py-2"
              />
            </div>
          )}

          {tab === 'ocr' && (
            <div className="space-y-3">
              {!ocrEnabled ? (
                <div
                  className="p-3 rounded-xl border bg-muted/40 text-muted-foreground"
                  title="Desactivado en el servidor (activa ENABLE_OCR=true con Tesseract)"
                >
                  <p className="font-medium text-foreground mb-0.5">OCR (inactivo)</p>
                  <p>Desactivado en el servidor (activa ENABLE_OCR=true con Tesseract).</p>
                </div>
              ) : (
                <div className="space-y-1">
                  <label className="font-medium">Idiomas OCR (Tesseract)</label>
                  <input
                    type="text"
                    value={ocrLanguages}
                    onChange={(e) => setOcrLanguages(e.target.value)}
                    placeholder="spa+eng"
                    className="w-full rounded-xl border bg-background px-3 py-2"
                  />
                </div>
              )}
            </div>
          )}

          {/* Save Mode & Output Name */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2 border-t">
            {tab !== 'extract' && canEdit && (
              <div className="space-y-1">
                <label className="font-medium">Modo de guardado</label>
                <select
                  value={saveMode}
                  onChange={(e) => setSaveMode(e.target.value as PdfSaveMode)}
                  className="w-full rounded-xl border bg-background px-3 py-2"
                >
                  <option value="new_version">Reemplazar archivo actual (nueva versión)</option>
                  <option value="copy">Guardar como nuevo archivo</option>
                </select>
                {saveMode === 'new_version' && (
                  <p className="text-[11px] text-muted-foreground">
                    La versión anterior se conserva en el historial de versiones del archivo.
                  </p>
                )}
              </div>
            )}
            {(tab === 'extract' || !canEdit || saveMode === 'copy') && (
              <div className="space-y-1">
                <label className="font-medium">Nombre de salida (opcional)</label>
                <input
                  type="text"
                  value={outputName}
                  onChange={(e) => setOutputName(e.target.value)}
                  placeholder="Automático"
                  className="w-full rounded-xl border bg-background px-3 py-2"
                />
              </div>
            )}
          </div>

          <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={() => onOpenChange(false)}
              className="px-4 py-2 rounded-xl border font-medium hover:bg-accent"
            >
              Cancelar
            </button>
            <button
              type="submit"
              disabled={submitting || (tab === 'ocr' && !ocrEnabled)}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-primary text-primary-foreground font-semibold hover:opacity-95 disabled:opacity-50"
            >
              {submitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              Ejecutar herramienta
            </button>
          </div>
        </form>
      </div>
    </Dialog>
  );
};
