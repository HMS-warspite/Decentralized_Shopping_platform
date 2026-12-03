import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    // Poseidon initialisation (circomlibjs) plus Groth16 helpers are not instant.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
