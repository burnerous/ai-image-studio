import { readFile, rename, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';

// Escape SDK identifiers, React diagnostics, and known Colab UI links/placeholders.
// Escape the separators in JS literals so the offline HTML has no literal network URLs.
const bundledIdentifiers = /\b(https?):\/\/(?=(?:www\.w3\.org\/|json-schema\.org\/|react\.dev\/errors\/|github\.com\/cfworker\b|\*\.example\.com|\[\$\{|colab\.research\.google\.com\/(?:drive\/\.\.\.|#create=true)))/gi;

export default defineConfig({
  base: './',
  build: { modulePreload: false },
  plugins: [
    react(),
    viteSingleFile(),
    {
      name: 'studio-app-html',
      enforce: 'post',
      writeBundle: {
        order: 'post',
        async handler({ dir }) {
          if (!dir) this.error('Studio build output directory is missing.');
          const indexPath = resolve(dir, 'index.html');
          const html = await readFile(indexPath, 'utf8');
          const offlineHtml = html.replace(/(<script\b[^>]*>)([\s\S]*?)(<\/script>)/gi,
            (_tag, open: string, script: string, close: string) =>
              open + script.replace(bundledIdentifiers, '$1:\\x2f\\x2f') + close);
          if (/https?:\/\//i.test(offlineHtml)) this.error('Studio HTML contains a literal network URL.');
          await writeFile(indexPath, offlineHtml, 'utf8');
          await rename(indexPath, resolve(dir, 'app.html'));
        },
      },
    },
  ],
});
