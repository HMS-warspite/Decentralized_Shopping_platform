/**
 * Integration-test infrastructure: a real Hardhat node and a real deployment.
 *
 * Nothing here is mocked. The suite spawns `hardhat node` as a child process,
 * deploys the actual compiled bytecode over JSON-RPC (including the PoseidonT3
 * library link), and points the relayer at it. That is the only way to prove the
 * pre-flight/queue logic behaves against a genuine EVM.
 */

import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { Contract, ContractFactory, JsonRpcProvider, Wallet } from 'ethers';
import type { InterfaceAbi } from 'ethers';

/** Repository root, derived from this file's location. */
export const REPO_ROOT = path.resolve(__dirname, '../../../..');
/** `packages/contracts`, where the Hardhat project lives. */
export const CONTRACTS_DIR = path.join(REPO_ROOT, 'packages/contracts');
/** Compiled artifacts produced by `pnpm --filter @shadow-bazaar/contracts compile`. */
export const ARTIFACTS_DIR = path.join(CONTRACTS_DIR, 'artifacts');
/** Circuit artifacts consumed by the prover. */
export const CIRCUITS_ARTIFACTS_DIR = path.join(REPO_ROOT, 'packages/circuits/artifacts');

/** Standard Hardhat mnemonic accounts (deterministic, funded with 10k ETH each). */
export const ACCOUNTS = {
  deployer: '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
  seller: '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
  buyer: '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a',
  relayer: '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6',
  attacker: '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a',
} as const;

/** Hardhat chain id. */
export const CHAIN_ID = 31337;

interface Artifact {
  abi: InterfaceAbi;
  bytecode: string;
  linkReferences?: Record<string, Record<string, { start: number; length: number }[]>>;
}

/** Load a compiled artifact by its source path and contract name. */
export function loadArtifact(sourcePath: string, name: string): Artifact {
  const file = path.join(ARTIFACTS_DIR, sourcePath, `${name}.json`);
  return JSON.parse(readFileSync(file, 'utf8')) as Artifact;
}

/**
 * Patch library placeholders into the bytecode.
 *
 * Hardhat normally does this for you; here we deploy with plain ethers, so the
 * `__$<hash>$__` markers have to be replaced using the `linkReferences` offsets
 * recorded in the artifact.
 */
export function linkBytecode(
  artifact: Artifact,
  libraries: Record<string, string>,
): string {
  const references = artifact.linkReferences ?? {};
  let hex = artifact.bytecode.slice(2);

  for (const perFile of Object.values(references)) {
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

/** Poll the node until it answers, or throw after `timeoutMs`. */
async function waitForNode(provider: JsonRpcProvider, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;

  while (Date.now() < deadline) {
    try {
      await provider.getBlockNumber();
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  throw new Error(`hardhat node did not become ready: ${String(lastError)}`);
}

/** A running node plus a handle to shut it down. */
export interface HardhatNodeHandle {
  provider: JsonRpcProvider;
  rpcUrl: string;
  stop: () => Promise<void>;
}

/**
 * Start `hardhat node` on `port` and wait until it accepts RPC calls.
 *
 * @param port TCP port for the JSON-RPC endpoint.
 */
export async function startHardhatNode(port: number): Promise<HardhatNodeHandle> {
  const rpcUrl = `http://127.0.0.1:${port}`;
  const logs: string[] = [];

  const command = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  const child: ChildProcess = spawn(
    command,
    ['hardhat', 'node', '--hostname', '127.0.0.1', '--port', String(port)],
    {
      cwd: CONTRACTS_DIR,
      env: { ...process.env, HARDHAT_DISABLE_TELEMETRY: '1' },
      // `shell` is required on Windows to execute the .cmd shim.
      shell: process.platform === 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  child.stdout?.on('data', (chunk: Buffer) => logs.push(chunk.toString()));
  child.stderr?.on('data', (chunk: Buffer) => logs.push(chunk.toString()));

  // cacheTimeout: -1 disables ethers' 250 ms JSON-RPC dedupe cache. Without it
  // two reads of the same method inside that window return identical results,
  // which silently reuses a nonce when transactions land faster than 250 ms.
  const provider = new JsonRpcProvider(rpcUrl, undefined, {
    staticNetwork: true,
    cacheTimeout: -1,
  });

  try {
    await waitForNode(provider, 120_000);
  } catch (error) {
    child.kill('SIGKILL');
    throw new Error(`${String(error)}\n--- hardhat node output ---\n${logs.join('').slice(-4000)}`);
  }

  const stop = async (): Promise<void> => {
    provider.destroy();
    if (child.exitCode !== null) return;

    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => resolve(), 5_000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });

      if (process.platform === 'win32' && child.pid !== undefined) {
        // `npx` spawns node as a grandchild on Windows; kill the whole tree.
        spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      } else {
        child.kill('SIGKILL');
      }
    });
  };

  return { provider, rpcUrl, stop };
}

/** Addresses of a deployed protocol instance. */
export interface DeployedProtocol {
  coreAddress: string;
  vaultAddress: string;
  treeAddress: string;
  verifierAddress: string;
  engineAddress: string;
}

/**
 * Deploy the full stack with the compiled artifacts.
 *
 * Order mirrors `scripts/deploy.ts`: the Poseidon library must exist before the
 * tree (it is linked in), the verifier before the core, and `setCore` after the
 * core so the tree knows who may insert leaves.
 */
export async function deployProtocol(provider: JsonRpcProvider): Promise<DeployedProtocol> {
  const deployer = new Wallet(ACCOUNTS.deployer, provider);

  const poseidonArtifact = loadArtifact('poseidon-solidity/PoseidonT3.sol', 'PoseidonT3');
  const poseidon = await new ContractFactory(
    poseidonArtifact.abi,
    poseidonArtifact.bytecode,
    deployer,
  ).deploy();
  await poseidon.waitForDeployment();
  const poseidonAddress = await poseidon.getAddress();

  const treeArtifact = loadArtifact(
    'contracts/IncrementalPoseidonTree.sol',
    'IncrementalPoseidonTree',
  );
  const tree = await new ContractFactory(
    treeArtifact.abi,
    linkBytecode(treeArtifact, { PoseidonT3: poseidonAddress }),
    deployer,
  ).deploy();
  await tree.waitForDeployment();

  const verifierArtifact = loadArtifact('contracts/Groth16Verifier.sol', 'Groth16Verifier');
  const verifier = await new ContractFactory(
    verifierArtifact.abi,
    verifierArtifact.bytecode,
    deployer,
  ).deploy();
  await verifier.waitForDeployment();

  const coreArtifact = loadArtifact('contracts/ShadowBazaarCore.sol', 'ShadowBazaarCore');
  const core = await new ContractFactory(
    coreArtifact.abi,
    coreArtifact.bytecode,
    deployer,
  ).deploy(await verifier.getAddress(), await tree.getAddress());
  await core.waitForDeployment();

  const coreAddress = await core.getAddress();
  const treeWithSigner = new Contract(await tree.getAddress(), treeArtifact.abi, deployer);
  await (await treeWithSigner.setCore(coreAddress)).wait();

  return {
    coreAddress,
    vaultAddress: await (core as any).vault(),
    treeAddress: await tree.getAddress(),
    verifierAddress: await verifier.getAddress(),
    engineAddress: await (core as any).engine(),
  };
}
