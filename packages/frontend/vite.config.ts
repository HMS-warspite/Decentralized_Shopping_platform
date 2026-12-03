import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { nodePolyfills } from 'vite-plugin-node-polyfills';
import { fileURLToPath, URL } from 'node:url';

// @noble/*, circomlibjs and snarkjs expect Node globals (Buffer, crypto, process)
// that do not exist in the browser — polyfill them explicitly (AGENTS.md §2.4).
export default defineConfig({
  plugins: [
    react(),
    nodePolyfills({
      include: ['buffer', 'crypto', 'stream', 'util', 'process', 'events'],
      globals: { Buffer: true, global: true, process: true },
      protocolImports: true,
    }),
  ],
  resolve: {
    alias: {
      // Consume the crypto library as TypeScript source: single source of truth,
      // no pre-build step, and Vite can tree-shake it in the production bundle.
      '@shadow-bazaar/shared-crypto': fileURLToPath(
        new URL('../shared-crypto/src/index.ts', import.meta.url),
      ),
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  worker: {
    format: 'es',
  },
  optimizeDeps: {
    exclude: ['@shadow-bazaar/shared-crypto'],
  },
  server: {
    port: 5173,
    strictPort: false,
  },
});
