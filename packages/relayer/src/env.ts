/**
 * `.env` discovery for a pnpm workspace.
 *
 * `import 'dotenv/config'` only looks at `process.cwd()`, so running
 * `pnpm --filter @shadow-bazaar/relayer dev` never sees the monorepo-root
 * `.env` (pnpm sets the cwd to the package). This loader walks up to the
 * workspace root and applies both files with an explicit precedence:
 *
 *   real process env  >  packages/relayer/.env  >  <repo>/.env
 *
 * The "real env wins" rule matters in CI and Docker, where the operator sets
 * values in the environment and a stale committed `.env` must never shadow them.
 */

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { parse } from 'dotenv';

/** Files that were actually read, for the start-up banner. */
export interface LoadedEnvFiles {
  root?: string;
  package?: string;
}

/** Walk up from `start` until the workspace marker is found. */
function findWorkspaceRoot(start: string): string | undefined {
  let dir = start;

  for (let depth = 0; depth < 6; depth += 1) {
    if (existsSync(path.join(dir, 'pnpm-workspace.yaml'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  return undefined;
}

/**
 * Apply `file` to `process.env` for every key not already set by the caller.
 *
 * @param file Absolute path to a `.env` file.
 * @param protectedKeys Keys that existed before any file was loaded.
 */
function applyFile(file: string, protectedKeys: Set<string>): boolean {
  if (!existsSync(file)) return false;

  let parsed: Record<string, string>;
  try {
    parsed = parse(readFileSync(file));
  } catch {
    // A malformed .env must not stop the service; the operator gets the usual
    // "RELAYER_PRIVATE_KEY is required" message instead.
    return false;
  }

  for (const [key, value] of Object.entries(parsed)) {
    if (protectedKeys.has(key)) continue;
    process.env[key] = value;
  }
  return true;
}

/**
 * Load the monorepo-root and package-level `.env` files.
 *
 * @param startDir Directory to start the workspace-root search from
 *        (defaults to this module's directory, so it works from `src/` and
 *        from a compiled `dist/` alike).
 */
export function loadDotEnv(startDir: string = __dirname): LoadedEnvFiles {
  const protectedKeys = new Set(Object.keys(process.env));
  const loaded: LoadedEnvFiles = {};

  const workspaceRoot = findWorkspaceRoot(startDir);
  if (workspaceRoot) {
    const rootFile = path.join(workspaceRoot, '.env');
    if (applyFile(rootFile, protectedKeys)) loaded.root = rootFile;
  }

  // Package-level file: `<pkg>/.env`. `__dirname` is either `<pkg>/src` or a
  // `<pkg>/dist*` folder, so `..` is the package root in both cases.
  const packageFile = path.resolve(startDir, '..', '.env');
  if (applyFile(packageFile, protectedKeys)) loaded.package = packageFile;

  return loaded;
}
