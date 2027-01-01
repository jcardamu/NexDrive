import type { BackgroundJob, JobResultJson } from '@/types/api';

const JOB_TYPE_LABELS: Record<string, string> = {
  'pdf.compress': 'Comprimir PDF',
  'pdf.protect': 'Proteger PDF',
  'pdf.unlock': 'Desbloquear PDF',
  'pdf.watermark': 'Marca de agua PDF',
  'pdf.page_numbers': 'Numerar páginas PDF',
  'pdf.extract': 'Extraer páginas PDF',
  'pdf.merge': 'Combinar PDFs',
  'pdf.ocr': 'OCR de PDF',
  'file.convert': 'Conversión de archivo',
  'file.convert_batch': 'Conversión por lotes',
  'images.to_pdf': 'Imágenes a PDF',
  'archive.compress': 'Comprimir archivo',
  'archive.extract': 'Extraer archivo',
  'image.remove_bg_batch': 'Quitar fondo con IA (lote)',
  'thumbnail.generate': 'Generar miniatura',
  'trash.purge': 'Limpiar papelera',
};

export function getJobTypeLabel(type: string): string {
  return JOB_TYPE_LABELS[type] ?? type;
}

export function parseJobResult(
  resultJson?: Record<string, unknown> | null
): JobResultJson {
  if (!resultJson || typeof resultJson !== 'object') return {};
  return resultJson as JobResultJson;
}

export function getJobFolderUrl(result: JobResultJson): string | null {
  const spaceId = typeof result.space_id === 'string' ? result.space_id : null;
  if (!spaceId) return null;
  const folderId =
    typeof result.folder_id === 'string' && result.folder_id
      ? result.folder_id
      : typeof result.parent_id === 'string' && result.parent_id
      ? result.parent_id
      : null;
  return folderId
    ? `/drive/spaces/${encodeURIComponent(spaceId)}?folder=${encodeURIComponent(folderId)}`
    : `/drive/spaces/${encodeURIComponent(spaceId)}`;
}

export function getJobOutputNodeId(
  job: Pick<BackgroundJob, 'output_node_id' | 'result_json'>
): string | null {
  const res = parseJobResult(job.result_json);
  if (typeof res.output_node_id === 'string' && res.output_node_id) {
    return res.output_node_id;
  }
  if (job.output_node_id) return job.output_node_id;
  if (Array.isArray(res.output_node_ids) && typeof res.output_node_ids[0] === 'string') {
    return res.output_node_ids[0];
  }
  return null;
}

const INTERNAL_JOB_ERROR_MARKERS = [
  'exec:',
  'executable file not found',
  '$path',
  'non-retryable job error:',
  'gs failed',
  'qpdf failed',
  'ffmpeg failed',
  'exit status',
];

export function formatUserJobError(raw?: string | null): string {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) return '';
  const lower = trimmed.toLowerCase();
  if (INTERNAL_JOB_ERROR_MARKERS.some((marker) => lower.includes(marker))) {
    return 'No se pudo procesar el archivo en el servidor. Inténtalo de nuevo más tarde.';
  }
  return trimmed;
}
