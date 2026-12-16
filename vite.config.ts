import { defineConfig } from 'vite';
import { studioBridge } from './tools/studio.mjs';
import { viteSingleFile } from 'vite-plugin-singlefile';

// `npm run build` produces a normal static site in dist/.
// `npm run build:single` inlines everything into one self-contained dist-single/index.html.
export default defineConfig(({ mode }) => ({
  base: './',
  // Avoid crawling local sample libraries and render folders on startup.
  optimizeDeps: { entries: ['index.html'] },
  server: {
    watch: {
      ignored: [
        '**/outputs/**', '**/*.wav', '**/*.flac',
        /[/\\](Drumkits|Serum banks|VSTS|Zenology|stem2-packages|\.?venv|__pycache__)([/\\]|$)/i,
      ],
    },
  },
  plugins: mode === 'single' ? [viteSingleFile()] : [studioBridge()],
  build: {
    outDir: mode === 'single' ? 'dist-single' : 'dist',
    target: 'es2022',
  },
}));
