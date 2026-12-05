#!/usr/bin/env node
/**
 * `pnpm dev:local` — bring the entire stack up with one command.
 *
 *   1. hardhat node            127.0.0.1:8545
 *   2. contracts deploy        -> refreshes shared-crypto/src/deployments.json
 *   3. circuits sync-frontend  -> public/zk/{wasm,zkey}
 *   4. relayer                127.0.0.1:8787 (Account #2 pays gas)
 *   5. vite dev server        127.0.0.1:5173
 *
 * Ctrl+C tears everything down (including the Windows process tree).
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';

import {
  ACCOUNTS,
  CONTRACTS_DIR,
  FRONTEND_DIR,
  NPX,
  PNPM,
  ROOT,
  killTree,
  runProcess,
  spawnProcess,
  startHardhatNode,
  startRelayer,
  waitFor,
} from './lib/protocol.mjs';

const NODE_PORT = 8545;
const RELAYER_PORT = 8787;
const FRONTEND_PORT = 5173;

const children = [];
let shuttingDown = false;

function banner(title) {
  const line = '─'.repeat(Math.max(12, title.length + 2));
  console.log(`\n\x1b[36m${line}\x1b[0m\n\x1b[1m${title}\x1b[0m\n\x1b[36m${line}\x1b[0m`);
}

function step(text) {
  console.log(`\x1b[36m▸\x1b[0m ${text}`);
}

async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('\n\x1b[33m▸ shutting down…\x1b[0m');
  for (const child of [...children].reverse()) killTree(child);
  // Give the OS a moment to release the ports before the shell prompt returns.
  setTimeout(() => process.exit(code), 400);
}

async function main() {
  banner('ShadowBazaar · local stack');

  // 0. shared-crypto must exist as CJS before the relayer can require it.
  step('building @shadow-bazaar/shared-crypto (CJS)');
  await runProcess(PNPM, ['--filter', '@shadow-bazaar/shared-crypto', 'build'], { cwd: ROOT });

  // 1. chain
  step(`starting hardhat node on 127.0.0.1:${NODE_PORT}`);
  const node = await startHardhatNode({ port: NODE_PORT });
  children.push(node.child);

  // 2. deploy
  step('deploying contracts (scripts/deploy.ts)');
  const deployOutput = await runProcess(
    NPX,
    ['hardhat', 'run', 'scripts/deploy.ts', '--network', 'localhost'],
    { cwd: CONTRACTS_DIR },
  );
  process.stdout.write(
    deployOutput
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => `  \x1b[90m${line}\x1b[0m`)
      .join('\n') + '\n',
  );

  const deploymentsPath = path.join(ROOT, 'packages/shared-crypto/src/deployments.json');
  const deployments = JSON.parse(readFileSync(deploymentsPath, 'utf8'));

  // 3. zk artifacts
  step('syncing circuit artifacts to packages/frontend/public/zk');
  await runProcess(PNPM, ['--filter', '@shadow-bazaar/circuits', 'sync-frontend'], { cwd: ROOT });

  // 4. relayer
  const relayerAccount = ACCOUNTS[2];
  step(`starting relayer on 127.0.0.1:${RELAYER_PORT} as ${relayerAccount.address}`);
  const relayer = await startRelayer({
    rpcUrl: node.rpcUrl,
    privateKey: relayerAccount.privateKey,
    port: RELAYER_PORT,
    core: deployments.contracts.core,
    vault: deployments.contracts.vault,
  });
  children.push(relayer.child);

  // 5. frontend
  step(`starting vite on 127.0.0.1:${FRONTEND_PORT}`);
  // `--host 127.0.0.1`: vite's default host is `localhost`, which on Windows
  // resolves to ::1 only — the readiness probe below would never connect.
  const frontend = spawnProcess(NPX, ['vite', '--host', '127.0.0.1', '--port', String(FRONTEND_PORT), '--strictPort'], {
    cwd: FRONTEND_DIR,
    env: {
      VITE_CHAIN_ID: '31337',
      VITE_RELAYER_URL: `http://127.0.0.1:${RELAYER_PORT}`,
      VITE_RPC_31337: node.rpcUrl,
    },
  });
  children.push(frontend);

  try {
    await waitFor('vite dev server', async () => {
      const response = await fetch(`http://127.0.0.1:${FRONTEND_PORT}/`).catch(() => undefined);
      return Boolean(response?.ok);
    });
  } catch (error) {
    console.error(frontend.capturedLog.join('').slice(-2000));
    throw error;
  }

  banner('ready');
  console.log(`
  \x1b[1mApp\x1b[0m        http://127.0.0.1:${FRONTEND_PORT}
  \x1b[1mRelayer\x1b[0m    http://127.0.0.1:${RELAYER_PORT}/api/health
  \x1b[1mChain\x1b[0m      ${node.rpcUrl}  (chainId 31337)

  \x1b[1mContracts\x1b[0m  core   ${deployments.contracts.core}
             vault  ${deployments.contracts.vault}
             tree   ${deployments.contracts.tree}
             engine ${deployments.contracts.engine}

  \x1b[1mAccounts\x1b[0m   (import any of these into MetaMask — 10 000 ETH each)
    #0 deployer  ${ACCOUNTS[0].address}   deploys contracts (no admin key)
    #1 seller    ${ACCOUNTS[1].address}   list goods, reveal keys
    #2 relayer   ${ACCOUNTS[2].address}   pays gas for relayed calls
    #3 buyer     ${ACCOUNTS[3].address}   buy, review anonymously, claim bounties

  \x1b[1mNext\x1b[0m
    1. open the app, connect account #1, click "Derive keys" then
       "Register identity on-chain" in the header strip
    2. go to /sell and publish something (digital items can be 1 MiB max)
    3. switch to account #3 to buy; keep the receipt JSON it offers
    4. /zk-review works with NO wallet — drop the receipt in and prove
    5. /stealth-vault scans the announcements and withdraws gaslessly

  \x1b[90mOptional: pnpm seed:demo seeds a seller + two listings for you.\x1b[0m
  \x1b[90mPress Ctrl+C to stop the node, the relayer and vite.\x1b[0m
`);

  await new Promise(() => {});
}

process.on('SIGINT', () => void shutdown(0));
process.on('SIGTERM', () => void shutdown(0));
process.on('unhandledRejection', (error) => {
  console.error('\x1b[31m✖\x1b[0m', error);
  void shutdown(1);
});

main().catch((error) => {
  console.error('\x1b[31m✖ failed to start:\x1b[0m', error);
  void shutdown(1);
});
