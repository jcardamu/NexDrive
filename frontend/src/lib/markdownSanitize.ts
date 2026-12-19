import DOMPurify from 'dompurify';

const SAFE_URL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:', 'tel:']);

const FORBIDDEN_TAGS = [
  'script',
  'style',
  'iframe',
  'object',
  'embed',
  'form',
  'input',
  'textarea',
  'select',
  'button',
  'link',
  'meta',
  'base',
  'svg',
  'math',
];

const FORBIDDEN_ATTRS = [
  'style',
  'srcdoc',
  'formaction',
  'xlink:href',
  'onerror',
  'onload',
  'onclick',
  'onmouseover',
  'onfocus',
  'onblur',
];

/**
 * Validates URLs rendered inside Markdown links and images.
 * Allows relative paths, hash anchors, and safe http/https/mailto/tel URLs.
 * Rejects javascript:, vbscript:, data:, file:, etc.
 */
export function sanitizeMarkdownUrl(rawUrl: string): string {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return '';

  // Allow relative paths and anchors
  if (trimmed.startsWith('#') || trimmed.startsWith('/') || trimmed.startsWith('./') || trimmed.startsWith('../')) {
    return trimmed;
  }

  // Strip control characters and whitespace tricks (e.g. "java\tscript:")
  const compact = trimmed.replace(/[\u0000-\u001F\u007F\s]+/g, '').toLowerCase();

  // Check if a scheme is present
  const colonIdx = compact.indexOf(':');
  if (colonIdx !== -1) {
    const slashIdx = compact.indexOf('/');
    const queryIdx = compact.indexOf('?');
    const hashIdx = compact.indexOf('#');
    const firstDelim = [slashIdx, queryIdx, hashIdx]
      .filter((i) => i !== -1)
      .reduce((min, cur) => Math.min(min, cur), Number.POSITIVE_INFINITY);

    if (colonIdx < firstDelim) {
      const protocol = compact.slice(0, colonIdx + 1);
      if (!SAFE_URL_PROTOCOLS.has(protocol)) {
        return '';
      }
    }
  }

  return trimmed;
}

/**
 * Strips any raw HTML tags / scripts / event handlers from rendered HTML using DOMPurify.
 */
export function sanitizeMarkdownHtml(dirtyHtml: string): string {
  if (!dirtyHtml) return '';
  return DOMPurify.sanitize(dirtyHtml, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: FORBIDDEN_TAGS,
    FORBID_ATTR: FORBIDDEN_ATTRS,
    ALLOW_DATA_ATTR: false,
    ALLOW_UNKNOWN_PROTOCOLS: false,
    ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto|tel):|[^a-z]|[a-z+.-]+(?:[^a-z+.-:]|$))/i,
  });
}

/**
 * Defense-in-depth helper: neutralizes raw HTML script/style/iframe blocks in Markdown source
 * before passing to ReactMarkdown (which also runs with skipHtml={true}).
 */
export function stripDangerousRawHtmlFromMarkdown(md: string): string {
  if (!md) return '';
  // Note: preserves fenced code blocks (``` ... ```) and inline code (`...`)
  const segments = md.split(/(```[\s\S]*?```|`[^`\n]+`)/g);
  return segments
    .map((seg, idx) => {
      // Odd indices are code blocks / inline code — leave untouched
      if (idx % 2 === 1) return seg;
      return sanitizeMarkdownHtml(seg);
    })
    .join('');
}
