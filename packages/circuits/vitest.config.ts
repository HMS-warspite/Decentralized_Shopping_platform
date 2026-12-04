import { defineConfig } from 'vitest/config';
import { fileURLToPath, URL } from 'node:url';

export default defineConfig({
  resolve: {
    alias: {
      // Consume shared-crypto as TypeScript source. This keeps the circuit tests
      // independent of the dist/cjs build (no stale artifacts possible) and lets
      // Vite tree-shake the Poseidon helpers it actually needs.
      '@shadow-bazaar/shared-crypto': fileURLToPath(
        new URL('../shared-crypto/src/index.ts', import.meta.url),
      ),
    },
  },
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    // A single Groth16 proof for ~4.4k constraints takes a few seconds; the
    // suite generates several (honest + tampered variants).
    testTimeout: 300_000,
    hookTimeout: 300_000,
  },
});
