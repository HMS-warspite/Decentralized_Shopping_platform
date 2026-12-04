import { defineConfig } from 'vitest/config';

/**
 * The integration suite owns a single Hardhat node and a single deployed
 * protocol, so test files must not run in parallel and the timeouts have to
 * accommodate node start-up (~10s) plus real Groth16 proving (~2s per proof).
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    testTimeout: 180_000,
    hookTimeout: 240_000,
    fileParallelism: false,
    pool: 'forks',
    poolOptions: { forks: { singleFork: true } },
  },
});
