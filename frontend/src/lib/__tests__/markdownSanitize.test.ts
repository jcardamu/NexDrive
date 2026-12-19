import React from 'react';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  sanitizeMarkdownHtml,
  sanitizeMarkdownUrl,
  stripDangerousRawHtmlFromMarkdown,
} from '../markdownSanitize';
import { MarkdownPreview } from '@/components/studios/markdown/MarkdownPreview';

describe('Markdown XSS sanitization', () => {
  it('blocks dangerous URL schemes and preserves safe links', () => {
    expect(sanitizeMarkdownUrl('javascript:alert(1)')).toBe('');
    expect(sanitizeMarkdownUrl('JaVaScRiPt:alert(document.cookie)')).toBe('');
    expect(sanitizeMarkdownUrl('java\tscript:alert(1)')).toBe('');
    expect(sanitizeMarkdownUrl('vbscript:msgbox(1)')).toBe('');
    expect(sanitizeMarkdownUrl('data:text/html,<script>alert(1)</script>')).toBe('');

    expect(sanitizeMarkdownUrl('https://nexdrive.local/docs')).toBe('https://nexdrive.local/docs');
    expect(sanitizeMarkdownUrl('http://example.com')).toBe('http://example.com');
    expect(sanitizeMarkdownUrl('mailto:user@example.com')).toBe('mailto:user@example.com');
    expect(sanitizeMarkdownUrl('/drive?folder=123')).toBe('/drive?folder=123');
    expect(sanitizeMarkdownUrl('#seccion-1')).toBe('#seccion-1');
  });

  it('strips script tags, iframes, svgs, and inline event handlers via DOMPurify', () => {
    const dirty =
      '<p onclick="alert(1)">Hola</p><script>alert(2)</script><img src="x" onerror="alert(3)"><iframe src="https://evil.example"></iframe><svg onload="alert(4)"></svg>';
    const clean = sanitizeMarkdownHtml(dirty);

    expect(clean).toContain('Hola');
    expect(clean).not.toContain('<script');
    expect(clean).not.toContain('alert(');
    expect(clean).not.toContain('onclick');
    expect(clean).not.toContain('onerror');
    expect(clean).not.toContain('<iframe');
    expect(clean).not.toContain('<svg');
    expect(clean).not.toContain('onload');
  });

  it('strips raw HTML outside code blocks while preserving fenced code snippets', () => {
    const md = [
      '# Título',
      '<script>alert(1)</script>',
      'Inline `<script>safe()</script>` example.',
      '```html',
      '<script>console.log("demo")</script>',
      '```',
    ].join('\n');

    const cleaned = stripDangerousRawHtmlFromMarkdown(md);
    expect(cleaned).toContain('# Título');
    expect(cleaned).toContain('`<script>safe()</script>`');
    expect(cleaned).toContain('<script>console.log("demo")</script>');
    expect(cleaned.split('```')[0]).not.toContain('<script>alert(1)</script>');
  });

  it('renders MarkdownPreview with GFM safely and drops raw HTML & javascript: links', () => {
    const xssMarkdown = [
      '# Guía Segura',
      '',
      '- [x] Tarea completada',
      '- [ ] Tarea pendiente',
      '',
      '| A | B |',
      '| - | - |',
      '| 1 | 2 |',
      '',
      '[No ejecutar](javascript:alert(1))',
      '[Enlace seguro](https://example.com)',
      '',
      '![img](javascript:alert(2))',
      '',
      '<script>alert("xss")</script>',
      '<img src=x onerror=alert("xss2")>',
    ].join('\n');

    const html = renderToStaticMarkup(
      React.createElement(MarkdownPreview, { content: xssMarkdown })
    );

    expect(html).toContain('Guía Segura');
    expect(html).toContain('<table');
    expect(html).toContain('type="checkbox"');
    expect(html).toContain('href="https://example.com"');
    expect(html).toContain('rel="noopener noreferrer nofollow"');
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('onerror');
  });
});
