import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    // Sends API and health calls to the hub started by npm run dev; its certificate is
    // self-signed, so it is not checked.
    proxy: {
      '/api': { target: 'https://localhost:8443', secure: false },
      '/health': 'http://localhost:8080',
    },
  },
});
