#!/usr/bin/env node
/**
 * ShadowBazaar — publish circuit artifacts to the frontend.
 *
 * The React app loads `AnonymousReview.wasm` and `AnonymousReview_final.zkey`
 * from `public/zk/` inside the crypto Web Worker. Those copies are DERIVED
 * files: they are git-ignored and must never be edited by hand.
 *
 * The authoritative, git-tracked originals live in `packages/circuits/artifacts/`
 * and are stamped against the circuit's .r1cs hash, so copying them here cannot
 * drift away from the committed Groth16Verifier.sol.
 *
 * Usage: pnpm --filter @shadow-bazaar/circuits sync-frontend
 *        (also runs automatically as `postbuild`)
 */
import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const pkgDir = resolve(here, '..');
const sourceDir = resolve(pkgDir, 'artifacts');
const targetDir = resolve(pkgDir, '..', 'frontend', 'public', 'zk');

/** Both files are required at runtime; a partial copy would break proving. */
const FILES = ['AnonymousReview.wasm', 'AnonymousReview_final.zkey'];

const missing = FILES.filter((file) => !existsSync(resolve(sourceDir, file)));
if (missing.length > 0) {
  console.error(
    `[sync-frontend] missing authoritative artifacts in ${sourceDir}:\n  ${missing.join('\n  ')}`,
  );
  console.error('[sync-frontend] run `pnpm --filter @shadow-bazaar/circuits build` first.');
  process.exit(1);
}

mkdirSync(targetDir, { recursive: true });

for (const file of FILES) {
  const from = resolve(sourceDir, file);
  const to = resolve(targetDir, file);
  copyFileSync(from, to);
  const sizeKb = (statSync(to).size / 1024).toFixed(0);
  console.log(`[sync-frontend] ${file} -> public/zk (${sizeKb} KB)`);
}

console.log(`[sync-frontend] done: ${targetDir}`);
