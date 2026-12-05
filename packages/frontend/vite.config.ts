import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { nodePolyfills } from 'vite-plugin-node-polyfills';
import { fileURLToPath, URL } from 'node:url';

/**
 * `@noble/*`, `circomlibjs` and `snarkjs` expect Node globals (Buffer, crypto,
 * process) that do not exist in the browser — polyfill them explicitly
 * (AGENTS.md §2.4).
 *
 * The polyfill has to be registered TWICE: once for the main bundle and once
 * for the worker bundle. Vite builds workers as a separate rollup graph with
 * its own plugin pipeline, so a main-thread-only plugin leaves the worker with
 * `Buffer is not defined` the first time snarkjs touches a byte array.
 */
const polyfills = () =>
  nodePolyfills({
    include: ['buffer', 'crypto', 'stream', 'util', 'process', 'events', 'os', 'path'],
    globals: { Buffer: true, global: true, process: true },
    protocolImports: true,
  });

export default defineConfig({
  plugins: [react(), polyfills()],
  resolve: {
    // Array form with the most specific entries first: the alias plugin matches
    // by prefix, so a bare `@shadow-bazaar/shared-crypto` entry placed first
    // would swallow `/e2ee` and resolve to `index.ts/e2ee`.
    alias: [
      {
        find: '@shadow-bazaar/shared-crypto/e2ee',
        replacement: fileURLToPath(new URL('../shared-crypto/src/e2ee.ts', import.meta.url)),
      },
      {
        find: '@shadow-bazaar/shared-crypto/stealth',
        replacement: fileURLToPath(new URL('../shared-crypto/src/stealth.ts', import.meta.url)),
      },
      {
        // Consume the crypto library as TypeScript source: single source of truth,
        // no pre-build step, and Vite can tree-shake it in the production bundle.
        find: '@shadow-bazaar/shared-crypto',
        replacement: fileURLToPath(new URL('../shared-crypto/src/index.ts', import.meta.url)),
      },
      {
        // Deployment addresses + ABIs, written by contracts/scripts/deploy.ts.
        find: '@deployments',
        replacement: fileURLToPath(new URL('../shared-crypto/src/deployments.json', import.meta.url)),
      },
      {
        find: '@',
        replacement: fileURLToPath(new URL('./src', import.meta.url)),
      },
    ],
  },
  worker: {
    format: 'es',
    // Same polyfills inside the worker bundle — see the note above.
    plugins: () => [polyfills()],
  },
  optimizeDeps: {
    exclude: ['@shadow-bazaar/shared-crypto'],
  },
  build: {
    target: 'es2022',
    // snarkjs + circomlibjs are large by nature; the warning would be noise.
    chunkSizeWarningLimit: 4096,
  },
  server: {
    port: 5173,
    strictPort: false,
  },
});
