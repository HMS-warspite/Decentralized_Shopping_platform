import { defineConfig } from 'vitest/config';
import { fileURLToPath, URL } from 'node:url';

/**
 * Unit tests for the DOM-free logic that the UI depends on: log decoding, the
 * view-tag parser, ciphertext sizing and the deposit constant. Anything that
 * needs a browser (wagmi, RainbowKit) is out of scope here and covered by the
 * typecheck + build gate instead.
 */
export default defineConfig({
  resolve: {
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
        find: '@shadow-bazaar/shared-crypto',
        replacement: fileURLToPath(new URL('../shared-crypto/src/index.ts', import.meta.url)),
      },
      {
        find: '@deployments',
        replacement: fileURLToPath(new URL('../shared-crypto/src/deployments.json', import.meta.url)),
      },
      {
        find: '@',
        replacement: fileURLToPath(new URL('./src', import.meta.url)),
      },
    ],
  },
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
  },
});
