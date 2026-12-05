#!/usr/bin/env node
/**
 * `pnpm seed:demo` — populate a freshly started local chain with something to look at.
 *
 * Creates, as the demo seller (Account #1):
 *   - an on-chain identity (X25519 + EIP-5564 public keys), so buyers can encrypt
 *     a shipping address and derive a stealth payout address;
 *   - one physical listing;
 *   - one honest digital listing (real encrypted BMT, `stock = 1`).
 *
 * Requires `pnpm dev:local` (chain + relayer) to be running.
 */

import { randomBytes } from 'node:crypto';

import {
  ACCOUNTS,
  CHAIN_ID,
  ROOT,
  downloadJson,
  ethers,
  relayerRequire,
  uploadBytes,
  uploadJson,
} from './lib/protocol.mjs';

const sc = relayerRequire('@shadow-bazaar/shared-crypto');

const RELAYER_URL = process.env.RELAYER_URL ?? 'http://127.0.0.1:8787';
const RPC_URL = process.env.RPC_URL ?? 'http://127.0.0.1:8545';

const PHYSICAL_PRICE = ethers.parseEther('0.5');
const DIGITAL_PRICE = ethers.parseEther('0.25');

function ok(text) {
  console.log(`  \x1b[32m✓\x1b[0m ${text}`);
}

function fail(text) {
  console.error(`  \x1b[31m✖\x1b[0m ${text}`);
}

/** Pull `ProductListed.productId` out of a receipt (no pre-read race). */
function productIdFromReceipt(contract, receipt) {
  for (const log of receipt.logs) {
    try {
      const parsed = contract.interface.parseLog(log);
      if (parsed?.name === 'ProductListed') return parsed.args.productId;
    } catch {
      // Not a core event.
    }
  }
  throw new Error('ProductListed event not found in the receipt');
}

/** Read the contract addresses the relayer already resolved. */
async function readDeployments() {
  const response = await fetch(`${RELAYER_URL}/api/health`).catch(() => undefined);
  if (!response?.ok) {
    throw new Error(
      `relayer is not reachable at ${RELAYER_URL} — start the stack with \`pnpm dev:local\` first`,
    );
  }
  const health = await response.json();
  return { core: health.coreAddress, vault: health.vaultAddress };
}

async function main() {
  console.log('\n\x1b[36m▸\x1b[0m seeding demo data\n');

  const { core: coreAddress, vault: vaultAddress } = await readDeployments();
  const provider = new ethers.JsonRpcProvider(RPC_URL, undefined, { cacheTimeout: -1 });

  const coreArtifact = JSON.parse(
    (await import('node:fs')).readFileSync(
      `${ROOT}/packages/contracts/artifacts/contracts/ShadowBazaarCore.sol/ShadowBazaarCore.json`,
      'utf8',
    ),
  );
  const vaultArtifact = JSON.parse(
    (await import('node:fs')).readFileSync(
      `${ROOT}/packages/contracts/artifacts/contracts/StealthEscrowVault.sol/StealthEscrowVault.json`,
      'utf8',
    ),
  );

  const seller = new ethers.Wallet(ACCOUNTS[1].privateKey, provider);
  const core = new ethers.Contract(coreAddress, coreArtifact.abi, seller);
  const vault = new ethers.Contract(vaultAddress, vaultArtifact.abi, seller);

  // --- identity ---------------------------------------------------------
  const signature = await seller.signMessage(sc.buildIdentityMessage(CHAIN_ID, seller.address));
  const keys = sc.deriveIdentityKeys(signature, CHAIN_ID, seller.address);
  const meta = sc.generateStealthMetaAddress(keys.pSpend, keys.pView);

  if (await vault.isRegistered(seller.address)) {
    ok(`seller identity already registered (${seller.address})`);
  } else {
    await (
      await vault.registerIdentity(keys.encryptionPubKey, meta.spendingPubKey, meta.viewingPubKey)
    ).wait();
    ok(`seller identity registered (${seller.address})`);
  }

  // --- physical listing -------------------------------------------------
  const physicalMetadata = {
    version: 1,
    name: 'Hand-lubed mechanical keyboard',
    description:
      '65% layout, lubed switches, PBT keycaps. Ships from the demo warehouse; the address you type is encrypted to the seller key and never stored in plaintext.',
    type: 'physical',
    category: 'hardware',
    createdAt: Math.floor(Date.now() / 1000),
  };
  const physicalRef = await uploadJson(RELAYER_URL, physicalMetadata);
  const physicalTx = await core.listPhysicalProduct(PHYSICAL_PRICE, 5n, physicalRef.uri);
  const physicalRc = await physicalTx.wait();
  const physicalProductId = productIdFromReceipt(core, physicalRc);
  ok(`physical listing #${physicalProductId} → ${physicalRef.cid}`);

  // --- digital listing --------------------------------------------------
  const fileBytes = new Uint8Array(randomBytes(2048));
  const key = sc.deriveSymmetricKey(new Uint8Array(randomBytes(32)));
  const { plaintext, encrypted } = sc.encryptFile(fileBytes, key);

  const bundle = new Uint8Array(encrypted.encNodes.length * 32);
  for (let i = 0; i < encrypted.encNodes.length; i += 1) {
    const word = encrypted.encNodes[i].replace(/^0x/, '').padStart(64, '0');
    for (let b = 0; b < 32; b += 1) bundle[i * 32 + b] = parseInt(word.slice(b * 2, b * 2 + 2), 16);
  }

  const ciphertextRef = await uploadBytes(RELAYER_URL, bundle);
  const digitalMetadata = {
    version: 1,
    name: 'Encrypted dataset (FairSwap demo)',
    description:
      'A 2 KiB payload delivered as an encrypted binary merkle tree. The key is revealed on-chain at delivery; every node is verifiable by the buyer.',
    type: 'digital',
    category: 'dataset',
    createdAt: Math.floor(Date.now() / 1000),
    fileName: 'demo-payload.bin',
    mimeType: 'application/octet-stream',
    fileLength: plaintext.fileLength,
    encryptedFileCID: ciphertextRef.uri,
    plainRoot: plaintext.plainRoot,
    encRoot: encrypted.encRoot,
    keyHash: encrypted.keyHash,
    bmtDepth: plaintext.depth,
  };
  const digitalRef = await uploadJson(RELAYER_URL, digitalMetadata);

  const digitalTx = await core.listDigitalProduct(DIGITAL_PRICE, 1n, digitalRef.uri, {
    plainRoot: plaintext.plainRoot,
    encRoot: encrypted.encRoot,
    keyHash: encrypted.keyHash,
    bmtDepth: plaintext.depth,
    encryptedFileCID: ciphertextRef.uri,
  });
  const digitalRc = await digitalTx.wait();
  const digitalProductId = productIdFromReceipt(core, digitalRc);
  ok(`digital listing #${digitalProductId} → ${digitalRef.cid}`);

  // Round-trip the metadata once, so a broken store is caught here and not in the UI.
  const roundTrip = await downloadJson(RELAYER_URL, digitalRef.cid);
  if (roundTrip.fileLength !== plaintext.fileLength) {
    fail('metadata round-trip mismatch');
    process.exitCode = 1;
  }

  console.log(`
  \x1b[1mSeeded.\x1b[0m Open http://127.0.0.1:5173 and connect Account #3 to buy.

    seller          ${seller.address}
    physical #${physicalProductId}  ${ethers.formatEther(PHYSICAL_PRICE)} ETH · stock 5
    digital  #${digitalProductId}  ${ethers.formatEther(DIGITAL_PRICE)} ETH · stock 1 · ${plaintext.fileLength} bytes

  \x1b[1mDigital listing key — copy the whole 66-character value.\x1b[0m
  After the buyer places the order, switch to Account #1, open /orders,
  paste it into the "Reveal key" field (or save it as .keys.json and import):

    productId  ${digitalProductId}
    key        ${key}

  \x1b[90mThis key is only printed here. Without it the listing can never be delivered.\x1b[0m
`);
}

main().catch((error) => {
  fail(error.message ?? String(error));
  process.exitCode = 1;
});
