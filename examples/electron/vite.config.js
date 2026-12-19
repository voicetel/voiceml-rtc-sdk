// Builds the renderer (index.html + src/renderer.ts) into dist/. Electron
// loads it from disk, so asset paths must be relative.
import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
});
