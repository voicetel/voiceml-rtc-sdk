// Vite serves the page and resolves the SDK's package imports. During
// development it forwards /api to the token server, so the page and the
// token come from one origin and no CORS is needed.
import { defineConfig } from 'vite';

// The base URL of a meeting service. When it is set, the dev server forwards
// /meet/v1 (requests and the event WebSocket) to it, for a service that does
// not accept requests from another origin.
const service = process.env.MEETING_SERVICE_URL;

export default defineConfig({
  server: {
    port: 5179,
    proxy: {
      '/api': 'http://localhost:3000',
      ...(service ? { '/meet/v1': { target: service, changeOrigin: true, ws: true } } : {}),
    },
  },
});
