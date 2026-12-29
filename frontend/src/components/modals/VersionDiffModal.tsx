import React, { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeftRight, Loader2 } from 'lucide-react';
import { api } from '@/api/client';
import {
  fetchAuthenticatedText,
  useAuthenticatedBlobUrl,
} from '@/lib/authenticatedMedia';
import { getFileCategory } from '@/lib/format';
import { Dialog } from '@/components/ui/Dialog';
import type { DriveNode, NodeVersion } from '@/types/api';

interface VersionDiffModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  node: DriveNode;
  leftVersion: NodeVersion;
  rightVersion: NodeVersion;
}

interface DiffLine {
  type: 'same' | 'removed' | 'added';
  leftNum?: number;
  rightNum?: number;
  text: string;
}

function computeSimpleLineDiff(leftText: string, rightText: string): DiffLine[] {
  const a = leftText.split(/\r?\n/);
  const b = rightText.split(/\r?\n/);
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;

  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      out.push({ type: 'same', leftNum: i + 1, rightNum: j + 1, text: a[i] });
      i += 1;
      j += 1;
      continue;
    }
    // Look ahead slightly to realign blocks
    const lookA = a.slice(i, i + 6).indexOf(b[j] ?? '');
    const lookB = b.slice(j, j + 6).indexOf(a[i] ?? '');
    if (j < b.length && (lookA === -1 || (lookB !== -1 && lookB <= lookA))) {
      if (lookB > 0) {
        for (let k = 0; k < lookB; k += 1) {
          out.push({ type: 'added', rightNum: j + k + 1, text: b[j + k] });
        }
        j += lookB;
        continue;
      }
      if (i < a.length) {
        out.push({ type: 'removed', leftNum: i + 1, text: a[i] });
        i += 1;
      }
      out.push({ type: 'added', rightNum: j + 1, text: b[j] });
      j += 1;
    } else if (i < a.length && lookA > 0) {
      for (let k = 0; k < lookA; k += 1) {
        out.push({ type: 'removed', leftNum: i + k + 1, text: a[i + k] });
      }
      i += lookA;
    } else if (i < a.length) {
      out.push({ type: 'removed', leftNum: i + 1, text: a[i] });
      i += 1;
    } else if (j < b.length) {
      out.push({ type: 'added', rightNum: j + 1, text: b[j] });
      j += 1;
    }
  }
  return out;
}

const ImageVersionCompare: React.FC<{
  leftUrl: string;
  rightUrl: string;
  leftLabel: string;
  rightLabel: string;
}> = ({ leftUrl, rightUrl, leftLabel, rightLabel }) => {
  const [slider, setSlider] = useState(50);
  const leftMedia = useAuthenticatedBlobUrl(leftUrl);
  const rightMedia = useAuthenticatedBlobUrl(rightUrl);

  if (leftMedia.loading || rightMedia.loading) {
    return (
      <div className="py-16 flex items-center justify-center gap-2 text-xs text-muted-foreground">
        <Loader2 className="w-4 h-4 animate-spin" /> Cargando imágenes...
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="relative h-[55vh] rounded-xl border bg-muted/30 overflow-hidden select-none">
        {rightMedia.src && (
          <img
            src={rightMedia.src}
            alt={rightLabel}
            className="absolute inset-0 w-full h-full object-contain pointer-events-none"
          />
        )}
        {leftMedia.src && (
          <div
            className="absolute inset-0 overflow-hidden pointer-events-none"
            style={{ clipPath: `inset(0 ${100 - slider}% 0 0)` }}
          >
            <img
              src={leftMedia.src}
              alt={leftLabel}
              className="w-full h-full object-contain"
            />
          </div>
        )}
        <div
          className="absolute top-0 bottom-0 w-0.5 bg-primary shadow"
          style={{ left: `${slider}%` }}
        />
        <span className="absolute top-2.5 left-2.5 px-2 py-0.5 rounded-full bg-black/65 text-white text-[11px] font-medium">
          {leftLabel}
        </span>
        <span className="absolute top-2.5 right-2.5 px-2 py-0.5 rounded-full bg-black/65 text-white text-[11px] font-medium">
          {rightLabel}
        </span>
      </div>
      <div className="flex items-center gap-3 text-xs">
        <span className="text-muted-foreground shrink-0">{leftLabel}</span>
        <input
          type="range"
          min={0}
          max={100}
          value={slider}
          onChange={(e) => setSlider(Number(e.target.value))}
          aria-label="Comparador antes y después"
          className="flex-1 accent-primary"
        />
        <span className="text-muted-foreground shrink-0">{rightLabel}</span>
      </div>
    </div>
  );
};

export const VersionDiffModal: React.FC<VersionDiffModalProps> = ({
  open,
  onOpenChange,
  node,
  leftVersion,
  rightVersion,
}) => {
  const category = getFileCategory(node.mime_type, node.name, node.is_folder);
  const isImage = category === 'image';
  const isText = category === 'markdown' || category === 'code' || node.mime_type.startsWith('text/');

  const leftUrl = api.getNodeVersionDownloadUrl(node.id, leftVersion.id, true);
  const rightUrl = api.getNodeVersionDownloadUrl(node.id, rightVersion.id, true);

  const leftLabel = `v${leftVersion.version_number}`;
  const rightLabel = `v${rightVersion.version_number}`;

  const textDiffQuery = useQuery({
    queryKey: ['version-diff-text', node.id, leftVersion.id, rightVersion.id],
    queryFn: async () => {
      const [left, right] = await Promise.all([
        fetchAuthenticatedText(leftUrl),
        fetchAuthenticatedText(rightUrl),
      ]);
      return { left, right };
    },
    enabled: open && isText,
    retry: false,
  });

  const diffLines = useMemo(() => {
    if (!textDiffQuery.data) return [];
    return computeSimpleLineDiff(textDiffQuery.data.left, textDiffQuery.data.right);
  }, [textDiffQuery.data]);

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Comparar "${node.name}" (${leftLabel} ↔ ${rightLabel})`}
      description={
        isImage
          ? 'Desliza para comparar visualmente ambas versiones de la imagen.'
          : 'Diferencias línea a línea entre las dos versiones seleccionadas.'
      }
      maxWidthClass="max-w-5xl"
    >
      {isImage ? (
        <ImageVersionCompare
          leftUrl={leftUrl}
          rightUrl={rightUrl}
          leftLabel={leftLabel}
          rightLabel={rightLabel}
        />
      ) : isText ? (
        textDiffQuery.isLoading ? (
          <div className="py-12 flex items-center justify-center gap-2 text-xs text-muted-foreground">
            <Loader2 className="w-4 h-4 animate-spin" /> Comparando versiones...
          </div>
        ) : textDiffQuery.isError ? (
          <p className="py-10 text-center text-xs text-muted-foreground">
            No se pudieron cargar ambas versiones para compararlas.
          </p>
        ) : (
          <div className="rounded-xl border overflow-hidden font-mono text-[11px] max-h-[65vh] overflow-y-auto">
            {diffLines.map((line, idx) => (
              <div
                key={idx}
                className={`flex gap-2 px-2.5 py-0.5 whitespace-pre-wrap break-all ${
                  line.type === 'added'
                    ? 'bg-emerald-500/15 text-emerald-800 dark:text-emerald-200'
                    : line.type === 'removed'
                    ? 'bg-rose-500/15 text-rose-800 dark:text-rose-200'
                    : 'text-foreground'
                }`}
              >
                <span className="w-8 shrink-0 text-right opacity-50 tabular-nums select-none">
                  {line.leftNum ?? ''}
                </span>
                <span className="w-8 shrink-0 text-right opacity-50 tabular-nums select-none">
                  {line.rightNum ?? ''}
                </span>
                <span className="w-4 shrink-0 text-center font-bold select-none">
                  {line.type === 'added' ? '+' : line.type === 'removed' ? '−' : ' '}
                </span>
                <span className="flex-1 min-w-0">{line.text || ' '}</span>
              </div>
            ))}
          </div>
        )
      ) : (
        <div className="py-10 text-center text-xs text-muted-foreground space-y-2">
          <ArrowLeftRight className="w-8 h-8 mx-auto opacity-40" />
          <p>
            La comparación visual está disponible para archivos de texto, código, Markdown e imágenes.
          </p>
        </div>
      )}
    </Dialog>
  );
};
