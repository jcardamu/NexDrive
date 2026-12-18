import { describe, expect, it } from 'vitest';
import {
  calculateChunkCount,
  formatBytes,
  formatEta,
  formatSpeed,
  getFileCategory,
  getFileExtension,
  inferMimeType,
} from '../format';

describe('format utilities', () => {
  it('formats byte sizes cleanly', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1024)).toBe('1.0 KB');
    expect(formatBytes(5 * 1024 * 1024)).toBe('5.0 MB');
    expect(formatBytes(2.5 * 1024 * 1024 * 1024)).toBe('2.5 GB');
  });

  it('formats speeds and ETA durations', () => {
    expect(formatSpeed(0)).toBe('—');
    expect(formatSpeed(2048)).toBe('2.0 KB/s');
    expect(formatEta(0)).toBe('—');
    expect(formatEta(42)).toBe('42s');
    expect(formatEta(125)).toBe('2m 5s');
    expect(formatEta(3665)).toBe('1h 1m');
  });

  it('extracts extensions and infers MIME types', () => {
    expect(getFileExtension('archive.tar.gz')).toBe('.gz');
    expect(getFileExtension('README')).toBe('');
    expect(getFileExtension('.gitignore')).toBe('');

    const mdFile = new File(['# hi'], 'notes.md', { type: '' });
    expect(inferMimeType(mdFile)).toBe('text/markdown');

    const goFile = new File(['package main'], 'main.go', { type: '' });
    expect(inferMimeType(goFile)).toBe('text/x-go');
  });

  it('categorizes files correctly', () => {
    expect(getFileCategory('inode/directory', 'src', true)).toBe('folder');
    expect(getFileCategory('image/webp', 'thumb.webp', false)).toBe('image');
    expect(getFileCategory('application/pdf', 'doc.pdf', false)).toBe('pdf');
    expect(getFileCategory('text/markdown', 'README.md', false)).toBe('markdown');
    expect(getFileCategory('application/json', 'package.json', false)).toBe('code');
    expect(getFileCategory('application/zip', 'bundle.zip', false)).toBe('archive');
  });

  it('calculates chunk counts including 0-byte edge case', () => {
    const tenMb = 10 * 1024 * 1024;
    expect(calculateChunkCount(0, tenMb)).toBe(1);
    expect(calculateChunkCount(tenMb, tenMb)).toBe(1);
    expect(calculateChunkCount(tenMb + 1, tenMb)).toBe(2);
  });
});
