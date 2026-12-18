import { describe, expect, it } from 'vitest';
import {
  areAllImageNodes,
  canConvertNode,
  getCommonTargetFormats,
  getSourceFormat,
  isSupportedArchive,
  stripArchiveExtension,
} from '../convertHelpers';
import { getJobFolderUrl, getJobOutputNodeId, getJobTypeLabel } from '../jobHelpers';
import type { ConvertFormatsResponse, DriveNode } from '@/types/api';

function makeNode(overrides: Partial<DriveNode> = {}): DriveNode {
  return {
    id: '00000000-0000-0000-0000-000000000001',
    space_id: '00000000-0000-0000-0000-000000000002',
    parent_id: null,
    name: 'file.bin',
    is_folder: false,
    mime_type: 'application/octet-stream',
    size_bytes: 100,
    thumbnail_status: 'none',
    created_at: '2026-12-18T00:00:00Z',
    updated_at: '2026-12-18T00:00:00Z',
    ...overrides,
  };
}

const SAMPLE_FORMATS: ConvertFormatsResponse = {
  ocr_enabled: true,
  gotenberg_enabled: true,
  rules: [
    {
      source_format: 'png',
      category: 'image',
      target_formats: ['jpg', 'webp', 'pdf'],
      engine: 'imagemagick',
    },
    {
      source_format: 'jpg',
      category: 'image',
      target_formats: ['png', 'webp', 'pdf'],
      engine: 'imagemagick',
    },
    {
      source_format: 'pdf',
      category: 'pdf',
      target_formats: ['png', 'jpg', 'txt'],
      engine: 'poppler',
    },
  ],
};

describe('convertHelpers', () => {
  it('extracts normalized source formats including tar.gz and jpeg', () => {
    expect(getSourceFormat(makeNode({ name: 'backup.tar.gz' }))).toBe('tar.gz');
    expect(getSourceFormat(makeNode({ name: 'photo.JPEG' }))).toBe('jpg');
    expect(getSourceFormat(makeNode({ name: 'doc.pdf', mime_type: 'application/pdf' }))).toBe('pdf');
  });

  it('detects supported archives accurately', () => {
    expect(isSupportedArchive(makeNode({ name: 'bundle.zip' }))).toBe(true);
    expect(isSupportedArchive(makeNode({ name: 'backup.tar.gz' }))).toBe(true);
    expect(isSupportedArchive(makeNode({ name: 'pack.tgz' }))).toBe(true);
    expect(isSupportedArchive(makeNode({ name: 'data.7z' }))).toBe(true);
    expect(isSupportedArchive(makeNode({ name: 'folder.zip', is_folder: true }))).toBe(false);
    expect(isSupportedArchive(makeNode({ name: 'notes.txt' }))).toBe(false);
  });

  it('computes common target formats and image-only detection', () => {
    const png = makeNode({ name: 'a.png', mime_type: 'image/png' });
    const jpg = makeNode({ name: 'b.jpeg', mime_type: 'image/jpeg' });
    const pdf = makeNode({ name: 'c.pdf', mime_type: 'application/pdf' });

    expect(canConvertNode(png, SAMPLE_FORMATS)).toBe(true);
    expect(getCommonTargetFormats([png, jpg], SAMPLE_FORMATS)).toEqual(['webp', 'pdf']);
    expect(getCommonTargetFormats([png, pdf], SAMPLE_FORMATS)).toEqual(['jpg']);
    expect(getCommonTargetFormats([png, makeNode({ name: 'note.xyz' })], SAMPLE_FORMATS)).toEqual([]);
    expect(areAllImageNodes([png, jpg], SAMPLE_FORMATS)).toBe(true);
    expect(areAllImageNodes([png, pdf], SAMPLE_FORMATS)).toBe(false);
  });

  it('strips archive extensions cleanly', () => {
    expect(stripArchiveExtension('project.tar.gz')).toBe('project');
    expect(stripArchiveExtension('assets.zip')).toBe('assets');
  });
});

describe('jobHelpers', () => {
  it('resolves job labels, folder URLs, and output node IDs', () => {
    expect(getJobTypeLabel('pdf.compress')).toBe('Comprimir PDF');
    expect(
      getJobFolderUrl({
        space_id: 'sp-1',
        folder_id: 'fld-2',
        parent_id: 'fld-1',
      })
    ).toBe('/drive/spaces/sp-1?folder=fld-2');
    expect(
      getJobFolderUrl({
        space_id: 'sp-1',
        parent_id: null,
      })
    ).toBe('/drive/spaces/sp-1');
    expect(
      getJobOutputNodeId({
        output_node_id: null,
        result_json: { output_node_id: 'node-99' },
      })
    ).toBe('node-99');
  });
});
