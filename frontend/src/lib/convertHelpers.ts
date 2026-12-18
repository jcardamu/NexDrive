import { getFileExtension } from './format';
import type {
  ConvertFormatRule,
  ConvertFormatsResponse,
  DriveNode,
} from '@/types/api';

const ARCHIVE_EXTS = new Set(['.zip', '.tar', '.gz', '.tgz', '.7z']);

export function getSourceFormat(node: Pick<DriveNode, 'name' | 'mime_type'>): string {
  const lower = node.name.toLowerCase();
  if (lower.endsWith('.tar.gz')) return 'tar.gz';
  const ext = getFileExtension(node.name).replace(/^\./, '');
  if (ext) return ext === 'jpeg' ? 'jpg' : ext;
  const m = (node.mime_type || '').toLowerCase();
  if (m === 'application/pdf') return 'pdf';
  if (m === 'image/jpeg') return 'jpg';
  if (m === 'image/png') return 'png';
  if (m === 'image/webp') return 'webp';
  return '';
}

export function isSupportedArchive(node: Pick<DriveNode, 'is_folder' | 'name'>): boolean {
  if (node.is_folder) return false;
  const lower = node.name.toLowerCase();
  if (lower.endsWith('.tar.gz')) return true;
  return ARCHIVE_EXTS.has(getFileExtension(node.name));
}

export function findFormatRule(
  node: Pick<DriveNode, 'name' | 'mime_type'>,
  formats?: ConvertFormatsResponse
): ConvertFormatRule | undefined {
  if (!formats?.rules) return undefined;
  const src = getSourceFormat(node);
  if (!src) return undefined;
  return formats.rules.find((r) => {
    const ruleSrc = r.source_format.toLowerCase();
    return ruleSrc === src || (src === 'jpg' && ruleSrc === 'jpeg');
  });
}

export function canConvertNode(
  node: Pick<DriveNode, 'is_folder' | 'name' | 'mime_type'>,
  formats?: ConvertFormatsResponse
): boolean {
  if (node.is_folder) return false;
  const rule = findFormatRule(node, formats);
  return Boolean(rule && rule.target_formats.length > 0);
}

export function getCommonTargetFormats(
  nodes: Array<Pick<DriveNode, 'is_folder' | 'name' | 'mime_type'>>,
  formats?: ConvertFormatsResponse
): string[] {
  if (!formats || nodes.length === 0) return [];
  const rules = nodes.map((n) => findFormatRule(n, formats));
  if (rules.some((r) => !r)) return [];
  const firstTargets = rules[0]!.target_formats;
  if (nodes.length === 1) return firstTargets;
  return firstTargets.filter((fmt) =>
    rules.slice(1).every((r) => r!.target_formats.includes(fmt))
  );
}

export function areAllImageNodes(
  nodes: Array<Pick<DriveNode, 'is_folder' | 'name' | 'mime_type'>>,
  formats?: ConvertFormatsResponse
): boolean {
  if (nodes.length === 0) return false;
  return nodes.every((n) => {
    if (n.is_folder) return false;
    const rule = findFormatRule(n, formats);
    if (rule) return rule.category === 'image';
    return (n.mime_type || '').toLowerCase().startsWith('image/');
  });
}

export function stripArchiveExtension(filename: string): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.tar.gz')) return filename.slice(0, -7) || 'archivo';
  const ext = getFileExtension(filename);
  if (ext) return filename.slice(0, -ext.length) || 'archivo';
  return filename;
}
