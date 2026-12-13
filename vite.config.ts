import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

const api = `http://127.0.0.1:${process.env.NEXUS_API_PORT ?? 8787}`;

export default defineConfig({
  server: {
    host: true,
    port: 5173,
    proxy: {
      '/api': { target: api, changeOrigin: false },
      '/ws': { target: api.replace('http', 'ws'), ws: true, changeOrigin: false },
    },
  },
  build: {
    target: 'es2022',
    rollupOptions: {
      input: {
        main: resolve(import.meta.dirname, 'index.html'),
        demo: resolve(import.meta.dirname, 'demo.html'),
      },
    },
  },
  test: {
    projects: [
      { extends: true, test: { name: 'core', environment: 'node', include: ['tests/**/*.test.ts'], exclude: ['tests/**/*.dom.test.ts'] } },
      { extends: true, test: { name: 'dom', environment: 'happy-dom', include: ['tests/**/*.dom.test.ts'] } },
    ],
  },
});
