import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:8080',
        changeOrigin: true,
      },
    },
  },
  build: {
    target: 'es2020',
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined;
          const norm = id.replace(/\\/g, '/');
          if (
            /\/node_modules\/(react|react-dom|react-router|react-router-dom|scheduler)\//.test(norm)
          ) {
            return 'react-vendor';
          }
          if (/\/node_modules\/@tanstack\//.test(norm)) {
            return 'tanstack';
          }
          if (/\/node_modules\/pdfjs-dist\//.test(norm)) {
            return 'pdfjs';
          }
          if (/\/node_modules\/pdf-lib\//.test(norm)) {
            return 'pdf-lib';
          }
          if (/\/node_modules\/fabric\//.test(norm)) {
            return 'fabric';
          }
          if (/\/node_modules\/(@codemirror|@lezer|codemirror)\//.test(norm)) {
            return 'codemirror';
          }
          if (/\/node_modules\/highlight\.js\//.test(norm)) {
            return 'hljs';
          }
          if (/\/node_modules\/zxcvbn\//.test(norm)) {
            return 'zxcvbn';
          }
          if (/\/node_modules\/@radix-ui\//.test(norm)) {
            return 'radix';
          }
          if (
            /\/node_modules\/(react-markdown|remark-gfm|dompurify|micromark|mdast|hast|unist|remark-|rehype-|unified|bail|trough|vfile|decode-named-character-reference|character-entities|property-information|space-separated-tokens|comma-separated-tokens|html-url-attributes|devlop|zwitch|longest-streak|ccount|escape-string-regexp|markdown-table|trim-lines|is-plain-obj)/.test(
              norm
            )
          ) {
            return 'markdown';
          }
          return undefined;
        },
      },
    },
  },
});
