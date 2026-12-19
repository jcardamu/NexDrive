import React, { useState } from 'react';
import {
  Check,
  Copy,
  Download,
  FileSpreadsheet,
  FileText,
  Loader2,
  Presentation,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import { api } from '@/api/client';
import { formatBytes, formatDateTime, getFileExtension } from '@/lib/format';
import { useAuthStore } from '@/stores/authStore';
import { useCapabilitiesStore } from '@/stores/capabilitiesStore';
import type { PluginViewerProps } from '@/plugins/types';

export const OfficeFallbackViewerComponent: React.FC<PluginViewerProps> = ({
  node,
  ctx,
}) => {
  const converterEnabled = useCapabilitiesStore((s) => s.converterEnabled);
  const isAuthenticated = Boolean(useAuthStore((s) => s.user));
  const [converting, setConverting] = useState(false);
  const [copiedSha, setCopiedSha] = useState(false);

  const ext = getFileExtension(node.name).toLowerCase();
  const isSheet = ['.xlsx', '.xls', '.ods', '.csv'].includes(ext);
  const isSlide = ['.pptx', '.ppt', '.odp'].includes(ext);

  const Icon = isSheet ? FileSpreadsheet : isSlide ? Presentation : FileText;
  const accentClasses = isSheet
    ? 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
    : isSlide
    ? 'bg-orange-500/10 text-orange-600 dark:text-orange-400'
    : 'bg-blue-500/10 text-blue-600 dark:text-blue-400';

  const typeLabel = isSheet
    ? 'Hoja de cálculo'
    : isSlide
    ? 'Presentación'
    : 'Documento ofimático';

  const handleConvertToPdf = async () => {
    setConverting(true);
    try {
      await api.convertFiles({
        node_id: node.id,
        target_format: 'pdf',
        merge_images_to_pdf: false,
        batch_output_mode: 'same_folder',
      });
      ctx.toast('Conversión a PDF iniciada. Consulta el centro de trabajos.', 'success');
    } catch (err) {
      ctx.toast(
        err instanceof Error ? err.message : 'No se pudo iniciar la conversión a PDF',
        'error'
      );
    } finally {
      setConverting(false);
    }
  };

  const handleCopySha = async () => {
    if (!node.sha256) return;
    await navigator.clipboard.writeText(node.sha256);
    setCopiedSha(true);
    ctx.toast('SHA-256 copiado al portapapeles', 'success');
    setTimeout(() => setCopiedSha(false), 1800);
  };

  return (
    <div className="flex items-center justify-center h-full w-full p-6">
      <div className="w-full max-w-md rounded-2xl border bg-card text-card-foreground shadow-xl p-7 space-y-6">
        <div className="flex flex-col items-center text-center gap-3">
          <div className={`w-16 h-16 rounded-2xl flex items-center justify-center ${accentClasses}`}>
            <Icon className="w-8 h-8" />
          </div>
          <div className="space-y-1 max-w-full">
            <h3 className="text-lg font-semibold break-all">{node.name}</h3>
            <p className="text-xs text-muted-foreground">
              {typeLabel} · La edición en línea no está activa en este servidor
            </p>
          </div>
        </div>

        <div className="rounded-xl bg-muted/50 border p-4 space-y-2.5 text-xs">
          <div className="flex justify-between gap-4">
            <span className="text-muted-foreground">Formato</span>
            <span className="font-mono font-medium uppercase">
              {ext.replace('.', '') || node.mime_type}
            </span>
          </div>
          <div className="flex justify-between gap-4">
            <span className="text-muted-foreground">Tamaño</span>
            <span className="font-medium">{formatBytes(node.size_bytes)}</span>
          </div>
          <div className="flex justify-between gap-4">
            <span className="text-muted-foreground">Modificado</span>
            <span className="font-medium">{formatDateTime(node.updated_at)}</span>
          </div>
          {node.sha256 && (
            <div className="pt-2 border-t space-y-1">
              <div className="flex items-center justify-between">
                <span className="text-muted-foreground inline-flex items-center gap-1">
                  <ShieldCheck className="w-3.5 h-3.5" /> SHA-256
                </span>
                <button
                  type="button"
                  onClick={() => void handleCopySha()}
                  className="inline-flex items-center gap-1 text-primary hover:underline"
                >
                  {copiedSha ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                  {copiedSha ? 'Copiado' : 'Copiar'}
                </button>
              </div>
              <p className="font-mono text-[11px] break-all text-muted-foreground">
                {node.sha256}
              </p>
            </div>
          )}
        </div>

        <div className="flex flex-col gap-2.5">
          <button
            type="button"
            onClick={() => ctx.downloadFile(node)}
            className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-primary text-primary-foreground text-sm font-medium hover:opacity-95 transition-opacity"
          >
            <Download className="w-4 h-4" />
            Descargar archivo
          </button>

          {converterEnabled && isAuthenticated && (
            <button
              type="button"
              onClick={() => void handleConvertToPdf()}
              disabled={converting}
              className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl border text-sm font-medium hover:bg-accent transition-colors disabled:opacity-50"
            >
              {converting ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <RefreshCw className="w-4 h-4" />
              )}
              Convertir a PDF
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
