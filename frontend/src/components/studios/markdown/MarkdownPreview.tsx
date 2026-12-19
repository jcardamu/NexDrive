import React, { useMemo } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  sanitizeMarkdownUrl,
  stripDangerousRawHtmlFromMarkdown,
} from '@/lib/markdownSanitize';

interface MarkdownPreviewProps {
  content: string;
  className?: string;
}

/**
 * Strict XSS-safe GitHub Flavored Markdown preview.
 * Strips dangerous raw HTML via DOMPurify (preserving code blocks),
 * disables raw HTML rendering in ReactMarkdown, and validates every URI.
 */
export const MarkdownPreview: React.FC<MarkdownPreviewProps> = ({
  content,
  className = '',
}) => {
  const safeContent = useMemo(
    () => stripDangerousRawHtmlFromMarkdown(content ?? ''),
    [content]
  );

  return (
    <article
      className={`max-w-4xl mx-auto p-6 sm:p-8 space-y-4 text-sm leading-7 [&_h1]:text-2xl [&_h1]:font-bold [&_h1]:border-b [&_h1]:pb-2 [&_h2]:text-xl [&_h2]:font-semibold [&_h2]:mt-6 [&_h3]:text-lg [&_h3]:font-semibold [&_p]:my-3 [&_ul]:list-disc [&_ul]:pl-6 [&_ol]:list-decimal [&_ol]:pl-6 [&_ul.contains-task-list]:list-none [&_ul.contains-task-list]:pl-1 [&_li.task-list-item]:flex [&_li.task-list-item]:items-start [&_li.task-list-item]:gap-2 [&_input[type=checkbox]]:mt-1.5 [&_code]:bg-muted [&_code]:px-1.5 [&_code]:py-0.5 [&_code]:rounded [&_code]:font-mono [&_code]:text-xs [&_pre]:bg-[#0d1117] [&_pre]:text-zinc-100 [&_pre]:p-4 [&_pre]:rounded-lg [&_pre]:overflow-x-auto [&_pre_code]:bg-transparent [&_pre_code]:p-0 [&_blockquote]:border-l-4 [&_blockquote]:border-primary/40 [&_blockquote]:pl-4 [&_blockquote]:italic [&_a]:text-primary [&_a]:underline [&_table]:w-full [&_table]:border-collapse [&_th]:border [&_th]:px-3 [&_th]:py-1.5 [&_th]:bg-muted [&_td]:border [&_td]:px-3 [&_td]:py-1.5 [&_img]:max-w-full [&_img]:rounded-lg [&_hr]:border-border ${className}`}
    >
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        skipHtml
        urlTransform={(url) => sanitizeMarkdownUrl(url)}
        components={{
          a: ({ node: _node, href, children, ...rest }) => {
            const safeHref = sanitizeMarkdownUrl(href ?? '');
            if (!safeHref) return <span>{children}</span>;
            return (
              <a
                {...rest}
                href={safeHref}
                target="_blank"
                rel="noopener noreferrer nofollow"
              >
                {children}
              </a>
            );
          },
          img: ({ node: _node, src, alt, ...rest }) => {
            const safeSrc = sanitizeMarkdownUrl(src ?? '');
            if (!safeSrc) return null;
            return <img {...rest} src={safeSrc} alt={alt ?? ''} loading="lazy" />;
          },
        }}
      >
        {safeContent}
      </ReactMarkdown>
    </article>
  );
};
