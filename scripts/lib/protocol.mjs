/**
 * Shared plumbing for the Phase 6 scripts.
 *
 * Both `dev-local.mjs` and `e2e-fullstack.mjs` need the same primitives: spawn a
 * real Hardhat node, wait for it, deploy the compiled protocol, start the
 * relayer and poll it. Keeping them here means the E2E run and the "one command"
 * developer flow exercise the same code path.
 *
 * `ethers` and `@shadow-bazaar/shared-crypto` are resolved from the relayer
 * package: pnpm's isolated layout does not hoist them to the repository root.
 */

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** Repository root (this file lives in `<root>/scripts/lib`). */
export const ROOT = path.resolve(HERE, '../..');
export const CONTRACTS_DIR = path.join(ROOT, 'packages/contracts');
export const RELAYER_DIR = path.join(ROOT, 'packages/relayer');
export const FRONTEND_DIR = path.join(ROOT, 'packages/frontend');
export const CIRCUITS_DIR = path.join(ROOT, 'packages/circuits');
export const ARTIFACTS_DIR = path.join(CONTRACTS_DIR, 'artifacts');
export const ZK_DIR = path.join(CIRCUITS_DIR, 'artifacts');

/** Resolve runtime deps from a package that actually declares them. */
export const relayerRequire = createRequire(path.join(RELAYER_DIR, 'package.json'));
export const ethers = relayerRequire('ethers');

/** Standard Hardhat mnemonic accounts (deterministic, 10k ETH each). */
export const ACCOUNTS = [
  {
    index: 0,
    role: 'deployer',
    address: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
    privateKey: '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
    purpose: 'deploys the protocol (nonce 0..N)',
  },
  {
    index: 1,
    role: 'seller',
    address: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
    privateKey: '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
    purpose: 'demo seller · registers identity, lists goods, reveals keys',
  },
  {
    index: 2,
    role: 'relayer',
    address: '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC',
    privateKey: '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a',
    purpose: 'pays gas for relayed reviews and withdrawals',
  },
  {
    index: 3,
    role: 'buyer',
    address: '0x90F79bf6EB2c4f870365E785982E1f101E93b906',
    privateKey: '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6',
    purpose: 'demo buyer · pays, reviews anonymously, claims bounties',
  },
  {
    index: 4,
    role: 'attacker',
    address: '0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65',
    privateKey: '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a',
    purpose: 'spare account for adversarial demos',
  },
];

export const CHAIN_ID = 31337;

/**
 * Spawn a long-running child process, capturing its output.
 *
 * On POSIX the child becomes its own process-group leader (`detached`) so
 * `killTree` can signal the whole group — `npx vite` spawns a real `vite` child,
 * and killing only the wrapper leaves an orphan holding the port.
 */
export function spawnProcess(command, args, options = {}) {
  const isWindows = process.platform === 'win32';
  const child = spawn(command, args, {
    cwd: options.cwd ?? ROOT,
    env: { ...process.env, ...(options.env ?? {}) },
    shell: isWindows,
    detached: !isWindows,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const log = [];
  child.stdout?.on('data', (chunk) => log.push(chunk.toString()));
  child.stderr?.on('data', (chunk) => log.push(chunk.toString()));
  child.capturedLog = log;

  return child;
}

/** Run a command to completion, streaming nothing, returning its output. */
export function runProcess(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawnProcess(command, args, options);
    child.once('error', reject);
    child.once('exit', (code) => {
      const output = child.capturedLog.join('');
      if (code === 0) resolve(output);
      else reject(new Error(`${command} ${args.join(' ')} exited with ${code}\n${output.slice(-4000)}`));
    });
  });
}

/** `npx` shim that works on Windows. */
export const NPX = process.platform === 'win32' ? 'npx.cmd' : 'npx';
export const PNPM = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';

/** Poll an async predicate until it returns truthy or the deadline passes. */
export async function waitFor(label, probe, { timeoutMs = 120_000, intervalMs = 250 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError;

  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }

  throw new Error(`timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`);
}

/** Start `hardhat node` and wait until it answers RPC. */
export async function startHardhatNode({ port, quiet = true } = {}) {
  const rpcUrl = `http://127.0.0.1:${port}`;
  const child = spawnProcess(NPX, ['hardhat', 'node', '--hostname', '127.0.0.1', '--port', String(port)], {
    cwd: CONTRACTS_DIR,
    env: { HARDHAT_DISABLE_TELEMETRY: '1' },
  });

  // Probe with a bare fetch first: constructing the provider before the node is
  // up makes ethers print "failed to detect network" every second.
  try {
    await waitFor('hardhat node', async () => {
      const response = await fetch(rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }),
      }).catch(() => undefined);
      return Boolean(response?.ok);
    });
  } catch (error) {
    killTree(child);
    throw new Error(`${error.message}\n${child.capturedLog.join('').slice(-3000)}`);
  }

  const provider = new ethers.JsonRpcProvider(rpcUrl, undefined, { cacheTimeout: -1 });
  await provider.getBlockNumber();

  if (!quiet) child.capturedLog.length = 0;

  return { child, provider, rpcUrl };
}

/** Kill a child and its whole process tree, on every platform. */
export function killTree(child) {
  if (!child || child.exitCode !== null || child.pid === undefined) return;

  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    return;
  }

  try {
    // Negative pid == the process group created by `detached: true`.
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    // Group already gone (or never created): fall back to the single process.
    try {
      child.kill('SIGKILL');
    } catch {
      // Nothing left to kill.
    }
  }
}

// ---------------------------------------------------------------------------
// Deployment
// ---------------------------------------------------------------------------

/** Load a compiled artifact. */
export function loadArtifact(sourcePath, name) {
  return JSON.parse(readFileSync(path.join(ARTIFACTS_DIR, sourcePath, `${name}.json`), 'utf8'));
}

/** Replace library placeholders using the artifact's `linkReferences`. */
export function linkBytecode(artifact, libraries) {
  let hex = artifact.bytecode.slice(2);

  for (const perFile of Object.values(artifact.linkReferences ?? {})) {
    for (const [libraryName, slots] of Object.entries(perFile)) {
      const address = libraries[libraryName];
      if (!address) throw new Error(`missing address for library ${libraryName}`);
      for (const slot of slots) {
        const start = slot.start * 2;
        hex = hex.slice(0, start) + address.slice(2).toLowerCase() + hex.slice(start + slot.length * 2);
      }
    }
  }

  return `0x${hex}`;
}

/**
 * Deploy the protocol from compiled artifacts.
 *
 * Deliberately in-process: `scripts/deploy.ts` rewrites the tracked
 * `deployments.json`, which would dirty the repository on every E2E run.
 */
export async function deployProtocol(provider, privateKey) {
  const deployer = new ethers.Wallet(privateKey, provider);
  const factory = (artifact, bytecode = artifact.bytecode) =>
    new ethers.ContractFactory(artifact.abi, bytecode, deployer);

  const poseidonArtifact = loadArtifact('poseidon-solidity/PoseidonT3.sol', 'PoseidonT3');
  const poseidon = await factory(poseidonArtifact).deploy();
  await poseidon.waitForDeployment();

  const treeArtifact = loadArtifact('contracts/IncrementalPoseidonTree.sol', 'IncrementalPoseidonTree');
  const tree = await factory(
    treeArtifact,
    linkBytecode(treeArtifact, { PoseidonT3: await poseidon.getAddress() }),
  ).deploy();
  await tree.waitForDeployment();

  const verifierArtifact = loadArtifact('contracts/Groth16Verifier.sol', 'Groth16Verifier');
  const verifier = await factory(verifierArtifact).deploy();
  await verifier.waitForDeployment();

  const coreArtifact = loadArtifact('contracts/ShadowBazaarCore.sol', 'ShadowBazaarCore');
  const core = await factory(coreArtifact).deploy(await verifier.getAddress(), await tree.getAddress());
  await core.waitForDeployment();

  const coreAddress = await core.getAddress();
  const treeWithSigner = new ethers.Contract(await tree.getAddress(), treeArtifact.abi, deployer);
  await (await treeWithSigner.setCore(coreAddress)).wait();

  const vaultAddress = await core.vault();
  const engineAddress = await core.engine();

  const vaultArtifact = loadArtifact('contracts/StealthEscrowVault.sol', 'StealthEscrowVault');
  const engineArtifact = loadArtifact('contracts/ReputationEngine.sol', 'ReputationEngine');

  return {
    deployer,
    core: new ethers.Contract(coreAddress, coreArtifact.abi, provider),
    vault: new ethers.Contract(vaultAddress, vaultArtifact.abi, provider),
    tree: new ethers.Contract(await tree.getAddress(), treeArtifact.abi, provider),
    engine: new ethers.Contract(engineAddress, engineArtifact.abi, provider),
    addresses: {
      core: coreAddress,
      vault: vaultAddress,
      tree: await tree.getAddress(),
      verifier: await verifier.getAddress(),
      engine: engineAddress,
      poseidon: await poseidon.getAddress(),
    },
  };
}

// ---------------------------------------------------------------------------
// Relayer
// ---------------------------------------------------------------------------

/** Start the relayer HTTP service and wait for `/api/health`. */
export async function startRelayer({ rpcUrl, privateKey, port, core, vault, ipfsDir }) {
  const child = spawnProcess(NPX, ['tsx', 'src/index.ts'], {
    cwd: RELAYER_DIR,
    env: {
      RPC_URL: rpcUrl,
      RELAYER_PRIVATE_KEY: privateKey,
      CORE_ADDRESS: core,
      VAULT_ADDRESS: vault,
      PORT: String(port),
      MIN_RELAYER_FEE: '0',
      RATE_LIMIT_ENABLED: 'false',
      IPFS_DEV_DIR: ipfsDir ?? path.join(RELAYER_DIR, '.relayer-ipfs-dev'),
    },
  });

  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    await waitFor('relayer /api/health', async () => {
      const response = await fetch(`${baseUrl}/api/health`);
      if (!response.ok) return false;
      const body = await response.json();
      return body.status === 'ok' ? body : false;
    });
  } catch (error) {
    killTree(child);
    throw new Error(`${error.message}\n${child.capturedLog.join('').slice(-3000)}`);
  }

  return { child, baseUrl };
}

/** Upload a JSON document to the relayer's offline IPFS store. */
export async function uploadJson(baseUrl, value) {
  const response = await fetch(`${baseUrl}/api/ipfs-dev`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: value }),
  });
  if (!response.ok) throw new Error(`ipfs-dev upload failed (${response.status}): ${await response.text()}`);
  return response.json();
}

/** Upload raw bytes (base64-encoded over the JSON API). */
export async function uploadBytes(baseUrl, bytes) {
  const response = await fetch(`${baseUrl}/api/ipfs-dev`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      content: Buffer.from(bytes).toString('base64'),
      encoding: 'base64',
      contentType: 'application/octet-stream',
    }),
  });
  if (!response.ok) throw new Error(`ipfs-dev upload failed (${response.status}): ${await response.text()}`);
  return response.json();
}

/** Download bytes from the offline IPFS store. */
export async function downloadBytes(baseUrl, cid) {
  const clean = String(cid).replace(/^ipfs:\/\//, '');
  const response = await fetch(`${baseUrl}/api/ipfs-dev/${clean}`);
  if (!response.ok) throw new Error(`ipfs-dev read failed (${response.status}) for ${clean}`);
  return new Uint8Array(await response.arrayBuffer());
}

/** Download JSON from the offline IPFS store. */
export async function downloadJson(baseUrl, cid) {
  const clean = String(cid).replace(/^ipfs:\/\//, '');
  const response = await fetch(`${baseUrl}/api/ipfs-dev/${clean}`);
  if (!response.ok) throw new Error(`ipfs-dev read failed (${response.status}) for ${clean}`);
  return response.json();
}
