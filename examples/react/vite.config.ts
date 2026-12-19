import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// During development, /api goes to the token server (../token-server).
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: { '/api': 'http://localhost:3000' },
  },
});
