import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    host: '0.0.0.0',
    port: 5173,
    strictPort: true,
    watch: {
      usePolling: true,
      interval: 300
    },
    hmr: {
      clientPort: 5173
    },
    proxy: {
      '/api': {
        target: 'http://backend:3000',
        changeOrigin: true
      },
      '/ws': {
        target: 'http://backend:3000',
        ws: true,
        changeOrigin: true
      },
      '/health': {
        target: 'http://backend:3000',
        changeOrigin: true
      }
    }
  }
});
