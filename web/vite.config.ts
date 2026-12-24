import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Stellar SDK ships Node-flavoured deps; Vite handles them, `global` is the
// one shim some transitive code still expects in the browser.
export default defineConfig({
  plugins: [react()],
  define: { global: 'globalThis' },
  build: { chunkSizeWarningLimit: 1600 },
});
