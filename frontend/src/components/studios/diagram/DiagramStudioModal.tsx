import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  ArrowRight,
  Circle,
  Diamond,
  Download,
  Loader2,
  MousePointer2,
  Pencil,
  Save,
  Square,
  StickyNote,
  Trash2,
  Type,
  Undo2,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/api/client';
import { useAuthStore } from '@/stores/authStore';

export type DiagramTool =
  | 'select'
  | 'rect'
  | 'ellipse'
  | 'diamond'
  | 'arrow'
  | 'text'
  | 'note'
  | 'draw';

interface DiagramElement {
  id: string;
  type: Exclude<DiagramTool, 'select'>;
  x: number;
  y: number;
  w: number;
  h: number;
  color: string;
  strokeWidth?: number;
  text?: string;
  points?: Array<{ x: number; y: number }>;
}

interface DiagramStudioModalProps {
  open: boolean;
  onClose: () => void;
  spaceId?: string | null;
  parentId?: string | null;
  folderLabel?: string | null;
}

const COLORS: Array<{ hex: string; name: string }> = [
  { hex: '#2563eb', name: 'Azul' },
  { hex: '#16a34a', name: 'Verde' },
  { hex: '#e11d48', name: 'Rojo' },
  { hex: '#d97706', name: 'Naranja' },
  { hex: '#7c3aed', name: 'Morado' },
  { hex: '#0f172a', name: 'Negro' },
  { hex: '#64748b', name: 'Gris pizarra' },
];

const STROKE_WIDTHS: Array<{ value: number; label: string }> = [
  { value: 2, label: 'Fino' },
  { value: 4, label: 'Medio' },
  { value: 6, label: 'Grueso' },
];

function renderElementSvgString(el: DiagramElement): string {
  const esc = (s: string) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const cx = el.x + el.w / 2;
  const cy = el.y + el.h / 2;
  const sw = el.strokeWidth ?? 2;

  switch (el.type) {
    case 'rect':
      return `<rect x="${el.x}" y="${el.y}" width="${Math.abs(el.w)}" height="${Math.abs(el.h)}" rx="8" fill="${el.color}22" stroke="${el.color}" stroke-width="${sw}" />${
        el.text ? `<text x="${cx}" y="${cy + 5}" text-anchor="middle" fill="#0f172a" font-family="sans-serif" font-size="14">${esc(el.text)}</text>` : ''
      }`;
    case 'ellipse':
      return `<ellipse cx="${cx}" cy="${cy}" rx="${Math.abs(el.w) / 2}" ry="${Math.abs(el.h) / 2}" fill="${el.color}22" stroke="${el.color}" stroke-width="${sw}" />${
        el.text ? `<text x="${cx}" y="${cy + 5}" text-anchor="middle" fill="#0f172a" font-family="sans-serif" font-size="14">${esc(el.text)}</text>` : ''
      }`;
    case 'diamond': {
      const pts = `${cx},${el.y} ${el.x + el.w},${cy} ${cx},${el.y + el.h} ${el.x},${cy}`;
      return `<polygon points="${pts}" fill="${el.color}22" stroke="${el.color}" stroke-width="${sw}" />${
        el.text ? `<text x="${cx}" y="${cy + 5}" text-anchor="middle" fill="#0f172a" font-family="sans-serif" font-size="14">${esc(el.text)}</text>` : ''
      }`;
    }
    case 'arrow':
      return `<line x1="${el.x}" y1="${el.y}" x2="${el.x + el.w}" y2="${el.y + el.h}" stroke="${el.color}" stroke-width="${sw}" marker-end="url(#nd-arrow)" />`;
    case 'note':
      return `<rect x="${el.x}" y="${el.y}" width="${Math.max(120, Math.abs(el.w))}" height="${Math.max(80, Math.abs(el.h))}" rx="6" fill="#fef08a" stroke="#eab308" stroke-width="2" />` +
        `<text x="${el.x + 12}" y="${el.y + 26}" fill="#422006" font-family="sans-serif" font-size="13">${esc(el.text || 'Nota')}</text>`;
    case 'text':
      return `<text x="${el.x}" y="${el.y}" fill="${el.color}" font-family="sans-serif" font-size="16" font-weight="600">${esc(el.text || 'Texto')}</text>`;
    case 'draw': {
      const d = (el.points ?? [])
        .map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`)
        .join(' ');
      return d ? `<path d="${d}" fill="none" stroke="${el.color}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round" />` : '';
    }
  }
}

export const DiagramStudioModal: React.FC<DiagramStudioModalProps> = ({
  open,
  onClose,
  spaceId,
  parentId = null,
  folderLabel = null,
}) => {
  const queryClient = useQueryClient();
  const systemStatus = useAuthStore((s) => s.systemStatus);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const targetFolderLabel = (folderLabel ?? '').trim() || 'Mi Unidad';

  const [name, setName] = useState('Diagrama');
  const [tool, setTool] = useState<DiagramTool>('rect');
  const [color, setColor] = useState(COLORS[0].hex);
  const [strokeWidth, setStrokeWidth] = useState<number>(2);
  const [elements, setElements] = useState<DiagramElement[]>([]);
  const [draft, setDraft] = useState<DiagramElement | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const selectedElement = useMemo(
    () => elements.find((el) => el.id === selectedId) ?? null,
    [elements, selectedId]
  );

  useEffect(() => {
    if (!open) return;
    window.dispatchEvent(new CustomEvent('nexdrive:studio-overlay', { detail: { open: true } }));
    return () => {
      window.dispatchEvent(new CustomEvent('nexdrive:studio-overlay', { detail: { open: false } }));
    };
  }, [open]);

  if (!open) return null;

  const getSvgPoint = (e: React.PointerEvent<SVGSVGElement>) => {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    return {
      x: Math.round(e.clientX - rect.left),
      y: Math.round(e.clientY - rect.top),
    };
  };

  const handlePointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    if (tool === 'select') {
      if ((e.target as Element).tagName === 'svg') {
        setSelectedId(null);
      }
      return;
    }
    const pt = getSvgPoint(e);
    const id = `el-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

    if (tool === 'text') {
      const txt = window.prompt('Texto:', 'Etiqueta');
      if (!txt?.trim()) return;
      setElements((prev) => [
        ...prev,
        { id, type: 'text', x: pt.x, y: pt.y, w: 0, h: 0, color, text: txt.trim() },
      ]);
      setSelectedId(id);
      return;
    }

    if (tool === 'note') {
      const txt = window.prompt('Texto de la nota adhesiva:', 'Idea importante');
      if (!txt?.trim()) return;
      setElements((prev) => [
        ...prev,
        { id, type: 'note', x: pt.x, y: pt.y, w: 160, h: 100, color: '#eab308', text: txt.trim() },
      ]);
      setSelectedId(id);
      return;
    }

    if (tool === 'draw') {
      setDraft({ id, type: 'draw', x: pt.x, y: pt.y, w: 0, h: 0, color, strokeWidth, points: [pt] });
      return;
    }

    setDraft({ id, type: tool, x: pt.x, y: pt.y, w: 1, h: 1, color, strokeWidth });
  };

  const handlePointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    if (!draft) return;
    const pt = getSvgPoint(e);
    if (draft.type === 'draw') {
      setDraft({ ...draft, points: [...(draft.points ?? []), pt] });
      return;
    }
    setDraft({ ...draft, w: pt.x - draft.x, h: pt.y - draft.y });
  };

  const handlePointerUp = () => {
    if (!draft) return;
    const normalized: DiagramElement =
      draft.type === 'arrow' || draft.type === 'draw'
        ? draft
        : {
            ...draft,
            x: draft.w < 0 ? draft.x + draft.w : draft.x,
            y: draft.h < 0 ? draft.y + draft.h : draft.y,
            w: Math.max(40, Math.abs(draft.w)),
            h: Math.max(30, Math.abs(draft.h)),
          };
    setElements((prev) => [...prev, normalized]);
    setSelectedId(normalized.id);
    setDraft(null);
  };

  const buildSvgDocument = (): string => {
    const rect = svgRef.current?.getBoundingClientRect();
    const w = Math.max(800, Math.round(rect?.width || 1200));
    const h = Math.max(500, Math.round(rect?.height || 700));
    const body = elements.map(renderElementSvgString).join('\n  ');
    return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" style="background:#ffffff">
  <defs>
    <marker id="nd-arrow" markerWidth="10" markerHeight="10" refX="8" refY="3" orient="auto">
      <path d="M0,0 L0,6 L9,3 z" fill="currentColor" />
    </marker>
  </defs>
  ${body}
</svg>`;
  };

  const handleExportSvg = () => {
    const svg = buildSvgDocument();
    const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${name.trim() || 'diagrama'}.svg`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  };

  const handleExportPng = () => {
    const svg = buildSvgDocument();
    const svgBlob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(svgBlob);
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = img.width || 1200;
      canvas.height = img.height || 700;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0);
        canvas.toBlob((png) => {
          if (!png) return;
          const pngUrl = URL.createObjectURL(png);
          const a = document.createElement('a');
          a.href = pngUrl;
          a.download = `${name.trim() || 'diagrama'}.png`;
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(pngUrl), 5000);
        }, 'image/png');
      }
      URL.revokeObjectURL(url);
    };
    img.src = url;
  };

  const handleSaveToDrive = async () => {
    if (!spaceId) {
      toast.error('Abre una unidad o carpeta para guardar el diagrama.');
      return;
    }
    setSaving(true);
    try {
      const base = (name.trim() || 'Diagrama').replace(/\.nexdraw\.json$/i, '');
      const filename = `${base}.nexdraw.json`;
      const payload = JSON.stringify({ version: 1, name: base, elements }, null, 2);
      const blob = new Blob([payload], { type: 'application/json' });
      const chunkBytes = (systemStatus?.max_upload_chunk_mb ?? 10) * 1024 * 1024;
      const session = await api.createUploadSession({
        space_id: spaceId,
        parent_id: parentId ?? null,
        relative_path: '',
        filename,
        mime_type: 'application/json',
        total_size: blob.size,
        chunk_size: chunkBytes,
        conflict_strategy: 'rename',
      });
      for (let i = 0; i < session.total_chunks; i += 1) {
        const s = i * session.chunk_size;
        await api.uploadChunk(session.id, i, blob.slice(s, Math.min(blob.size, s + session.chunk_size)));
      }
      await api.completeUploadSession(session.id);
      toast.success(`Diagrama "${filename}" guardado en ${targetFolderLabel}`);
      void queryClient.invalidateQueries({ queryKey: ['nodes'] });
      void queryClient.invalidateQueries({ queryKey: ['spaces'] });
      onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error al guardar diagrama');
    } finally {
      setSaving(false);
    }
  };

  const tools: Array<{ id: DiagramTool; label: string; icon: React.ReactNode }> = [
    { id: 'select', label: 'Seleccionar', icon: <MousePointer2 className="w-4 h-4" /> },
    { id: 'rect', label: 'Rectángulo', icon: <Square className="w-4 h-4" /> },
    { id: 'ellipse', label: 'Elipse', icon: <Circle className="w-4 h-4" /> },
    { id: 'diamond', label: 'Rombo', icon: <Diamond className="w-4 h-4" /> },
    { id: 'arrow', label: 'Flecha', icon: <ArrowRight className="w-4 h-4" /> },
    { id: 'text', label: 'Texto', icon: <Type className="w-4 h-4" /> },
    { id: 'note', label: 'Nota', icon: <StickyNote className="w-4 h-4" /> },
    { id: 'draw', label: 'Dibujo libre', icon: <Pencil className="w-4 h-4" /> },
  ];

  const renderElement = (el: DiagramElement) => {
    const isSel = el.id === selectedId;
    const cx = el.x + el.w / 2;
    const cy = el.y + el.h / 2;
    const sw = (el.strokeWidth ?? 2) + (isSel ? 1 : 0);
    const common = {
      onClick: (ev: React.MouseEvent) => {
        ev.stopPropagation();
        setSelectedId(el.id);
      },
      className: isSel ? 'cursor-pointer filter drop-shadow' : 'cursor-pointer',
    };

    switch (el.type) {
      case 'rect':
        return (
          <g key={el.id} {...common}>
            <rect
              x={el.w < 0 ? el.x + el.w : el.x}
              y={el.h < 0 ? el.y + el.h : el.y}
              width={Math.abs(el.w)}
              height={Math.abs(el.h)}
              rx={8}
              fill={`${el.color}22`}
              stroke={el.color}
              strokeWidth={sw}
            />
            {el.text && (
              <text x={cx} y={cy + 5} textAnchor="middle" fill="#0f172a" fontSize={14}>
                {el.text}
              </text>
            )}
          </g>
        );
      case 'ellipse':
        return (
          <g key={el.id} {...common}>
            <ellipse
              cx={cx}
              cy={cy}
              rx={Math.abs(el.w) / 2}
              ry={Math.abs(el.h) / 2}
              fill={`${el.color}22`}
              stroke={el.color}
              strokeWidth={sw}
            />
            {el.text && (
              <text x={cx} y={cy + 5} textAnchor="middle" fill="#0f172a" fontSize={14}>
                {el.text}
              </text>
            )}
          </g>
        );
      case 'diamond':
        return (
          <g key={el.id} {...common}>
            <polygon
              points={`${cx},${el.y} ${el.x + el.w},${cy} ${cx},${el.y + el.h} ${el.x},${cy}`}
              fill={`${el.color}22`}
              stroke={el.color}
              strokeWidth={sw}
            />
            {el.text && (
              <text x={cx} y={cy + 5} textAnchor="middle" fill="#0f172a" fontSize={14}>
                {el.text}
              </text>
            )}
          </g>
        );
      case 'arrow':
        return (
          <line
            key={el.id}
            {...common}
            x1={el.x}
            y1={el.y}
            x2={el.x + el.w}
            y2={el.y + el.h}
            stroke={el.color}
            strokeWidth={sw}
            markerEnd="url(#nd-diagram-arrow)"
          />
        );
      case 'note':
        return (
          <g key={el.id} {...common}>
            <rect
              x={el.x}
              y={el.y}
              width={Math.max(120, Math.abs(el.w))}
              height={Math.max(80, Math.abs(el.h))}
              rx={6}
              fill="#fef08a"
              stroke={isSel ? '#ca8a04' : '#eab308'}
              strokeWidth={isSel ? 3 : 2}
            />
            <text x={el.x + 12} y={el.y + 28} fill="#422006" fontSize={13}>
              {el.text || 'Nota'}
            </text>
          </g>
        );
      case 'text':
        return (
          <text
            key={el.id}
            {...common}
            x={el.x}
            y={el.y}
            fill={el.color}
            fontSize={16}
            fontWeight={600}
          >
            {el.text || 'Texto'}
          </text>
        );
      case 'draw': {
        const d = (el.points ?? [])
          .map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${p.x} ${p.y}`)
          .join(' ');
        return (
          <path
            key={el.id}
            {...common}
            d={d}
            fill="none"
            stroke={el.color}
            strokeWidth={sw}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        );
      }
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-background text-foreground">
      <header className="h-14 border-b bg-card px-3 sm:px-4 flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-xl hover:bg-accent text-muted-foreground"
            title="Cerrar"
            aria-label="Cerrar"
          >
            <X className="w-5 h-5" />
          </button>
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="px-2.5 py-1 rounded-lg border bg-background text-sm font-semibold w-36 sm:w-52"
            placeholder="Nombre del diagrama"
          />
          <span className="hidden md:inline text-[11px] text-muted-foreground">.nexdraw.json</span>
          <span
            className="hidden sm:inline-flex items-center px-2 py-0.5 rounded-full bg-muted text-[11px] text-muted-foreground truncate max-w-[180px]"
            title={`Guardando en: ${targetFolderLabel}`}
          >
            Guardando en: {targetFolderLabel}
          </span>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={handleExportSvg}
            className="hidden sm:inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-medium hover:bg-accent"
          >
            <Download className="w-3.5 h-3.5" /> SVG
          </button>
          <button
            type="button"
            onClick={handleExportPng}
            className="hidden sm:inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-medium hover:bg-accent"
          >
            <Download className="w-3.5 h-3.5" /> PNG
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={() => void handleSaveToDrive()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-primary text-primary-foreground text-xs font-semibold hover:opacity-95 disabled:opacity-50 whitespace-nowrap"
          >
            {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
            Guardar en {targetFolderLabel}
          </button>
        </div>
      </header>

      {/* Toolbar */}
      <div className="px-3 py-2 border-b bg-muted/30 flex flex-wrap items-center gap-2 shrink-0 text-xs">
        <div className="flex items-center gap-1 overflow-x-auto">
          {tools.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setTool(t.id)}
              title={t.label}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border font-medium whitespace-nowrap ${
                tool === t.id
                  ? 'bg-primary text-primary-foreground border-primary'
                  : 'bg-background hover:bg-accent'
              }`}
            >
              {t.icon}
              <span className="hidden lg:inline">{t.label}</span>
            </button>
          ))}
        </div>

        <div className="h-5 w-px bg-border" />

        <div className="flex items-center gap-1.5">
          {COLORS.map((c) => (
            <button
              key={c.hex}
              type="button"
              onClick={() => {
                setColor(c.hex);
                if (selectedId) {
                  setElements((prev) =>
                    prev.map((el) => (el.id === selectedId ? { ...el, color: c.hex } : el))
                  );
                }
              }}
              className={`w-6 h-6 rounded-full border-2 transition-transform ${
                color === c.hex
                  ? 'border-foreground ring-2 ring-primary/40 scale-110'
                  : 'border-border/80 ring-1 ring-black/15 dark:ring-white/25 hover:scale-105'
              }`}
              style={{ backgroundColor: c.hex }}
              title={c.name}
              aria-label={c.name}
            />
          ))}
        </div>

        <div className="h-5 w-px bg-border" />

        <div className="inline-flex items-center gap-1" role="group" aria-label="Grosor de trazo">
          {STROKE_WIDTHS.map((swOpt) => (
            <button
              key={swOpt.value}
              type="button"
              onClick={() => {
                setStrokeWidth(swOpt.value);
                if (selectedId) {
                  setElements((prev) =>
                    prev.map((el) =>
                      el.id === selectedId ? { ...el, strokeWidth: swOpt.value } : el
                    )
                  );
                }
              }}
              title={`${swOpt.label} (${swOpt.value}px)`}
              aria-label={`Grosor ${swOpt.label} (${swOpt.value}px)`}
              className={`inline-flex items-center gap-1.5 px-2 py-1 rounded-lg border text-[11px] font-medium whitespace-nowrap ${
                strokeWidth === swOpt.value
                  ? 'bg-primary text-primary-foreground border-primary'
                  : 'bg-background hover:bg-accent'
              }`}
            >
              <span
                className="inline-block w-3.5 rounded-full bg-current"
                style={{ height: `${swOpt.value}px` }}
              />
              <span className="hidden xl:inline">{swOpt.label}</span>
            </button>
          ))}
        </div>

        <div className="ml-auto flex items-center gap-1">
          <button
            type="button"
            disabled={elements.length === 0}
            onClick={() => setElements((prev) => prev.slice(0, -1))}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border bg-background hover:bg-accent disabled:opacity-40"
          >
            <Undo2 className="w-3.5 h-3.5" /> Deshacer
          </button>
          {selectedElement && (
            <button
              type="button"
              onClick={() => {
                setElements((prev) => prev.filter((el) => el.id !== selectedId));
                setSelectedId(null);
              }}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border text-destructive bg-background hover:bg-destructive/10"
            >
              <Trash2 className="w-3.5 h-3.5" /> Eliminar
            </button>
          )}
        </div>
      </div>

      {/* Canvas */}
      <div className="flex-1 min-h-0 overflow-hidden bg-white relative">
        <svg
          ref={svgRef}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerLeave={handlePointerUp}
          className={`w-full h-full touch-none ${
            tool === 'select' ? 'cursor-default' : 'cursor-crosshair'
          }`}
          style={{
            backgroundImage: 'radial-gradient(#cbd5e1 1px, transparent 1px)',
            backgroundSize: '20px 20px',
          }}
        >
          <defs>
            <marker
              id="nd-diagram-arrow"
              markerWidth="10"
              markerHeight="10"
              refX="8"
              refY="3"
              orient="auto"
            >
              <path d="M0,0 L0,6 L9,3 z" fill="#475569" />
            </marker>
          </defs>
          {elements.map(renderElement)}
          {draft && renderElement(draft)}
        </svg>
        {elements.length === 0 && !draft && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center text-slate-400 text-sm">
            Elige una forma o herramienta arriba y dibuja sobre el lienzo
          </div>
        )}
      </div>
    </div>
  );
};
