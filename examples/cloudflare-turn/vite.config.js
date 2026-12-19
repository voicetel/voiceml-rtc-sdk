// Vite serves the page and resolves the SDK's package imports. During
// development it forwards /api to the token server, so the page and the
// token come from one origin and no CORS is needed.
import { defineConfig } from 'vite';

export default defineConfig({
  server: {
    port: 5173,
    proxy: { '/api': 'http://localhost:3000' },
  },
});
