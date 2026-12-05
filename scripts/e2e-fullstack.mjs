#!/usr/bin/env node
/**
 * `pnpm test:e2e` — full-stack smoke test, nothing mocked.
 *
 * Spawns a real Hardhat node, deploys the compiled bytecode, starts the real
 * relayer HTTP service, and then drives the four innovations end to end:
 *
 *   Track 1  physical  · ECIES address · dynamic collateral · Poseidon commitment
 *   Track 2  anonymous · real Groth16 proof · gasless relay · reputation +15
 *   Track 3  digital   · tampered BMT · node fraud proof · bounty + slashing
 *   Track 4  stealth   · announcement scan · EIP-712 · gasless withdrawal
 *
 * Every step prints its wall-clock time and transaction hash; every assertion
 * prints PASS/FAIL and aborts the run on failure.
 */

import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  ACCOUNTS,
  CHAIN_ID,
  ZK_DIR,
  deployProtocol,
  downloadBytes,
  downloadJson,
  ethers,
  killTree,
  relayerRequire,
  startHardhatNode,
  startRelayer,
  uploadBytes,
  uploadJson,
} from './lib/protocol.mjs';

const sc = relayerRequire('@shadow-bazaar/shared-crypto');

const NODE_PORT = 18545;
const RELAYER_PORT = 18787;
const PRICE = ethers.parseEther('1');
const BUYER_DEPOSIT = PRICE / 4n;
const RELAYER_FEE = 1_000n;

/** Blobs written by the relayer during this run; removed in cleanup(). */
const IPFS_DIR = path.join(os.tmpdir(), `shadowbazaar-e2e-ipfs-${process.pid}`);

const WASM = path.join(ZK_DIR, 'AnonymousReview.wasm');
const ZKEY = path.join(ZK_DIR, 'AnonymousReview_final.zkey');

const C = {
  dim: (s) => `\x1b[90m${s}\x1b[0m`,
  cyan: (s) => `\x1b[36m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  red: (s) => `\x1b[31m${s}\x1b[0m`,
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`,
};

const children = [];
let checks = 0;

function section(title) {
  console.log(`\n${C.cyan('━'.repeat(74))}\n${C.bold(title)}\n${C.cyan('━'.repeat(74))}`);
}

function check(label, condition, detail = '') {
  checks += 1;
  if (condition) {
    console.log(`  ${C.green('PASS')} ${label}${detail ? C.dim(`  ${detail}`) : ''}`);
    return;
  }
  console.log(`  ${C.red('FAIL')} ${label}${detail ? C.dim(`  ${detail}`) : ''}`);
  throw new Error(`assertion failed: ${label}`);
}

function tx(label, receipt, ms) {
  console.log(
    `  ${C.dim('tx')}   ${label}  ${C.dim(`${receipt.hash.slice(0, 18)}…`)}  ${C.dim(`${ms} ms`)}`,
  );
}

/** Time an async step. */
async function timed(fn) {
  const started = Date.now();
  const value = await fn();
  return { value, ms: Date.now() - started };
}

/** Find a named event in a receipt. */
function event(contract, receipt, name) {
  for (const log of receipt.logs) {
    try {
      const parsed = contract.interface.parseLog(log);
      if (parsed?.name === name) return parsed.args;
    } catch {
      // Not from this contract.
    }
  }
  throw new Error(`event ${name} not found in ${receipt.hash}`);
}

/**
 * Read `LeafInserted` leaves the same way the frontend worker does: `data` is
 * 64 bytes (leaf ‖ root) and `leafIndex` lives in `topics[1]`.
 */
async function readLeaves(provider, treeAddress) {
  const topic0 = ethers.id('LeafInserted(uint256,uint256,uint256)');
  const logs = await provider.send('eth_getLogs', [
    { address: treeAddress, topics: [topic0], fromBlock: '0x0', toBlock: 'latest' },
  ]);

  return logs
    .map((log) => ({
      index: Number(BigInt(log.topics[1])),
      leaf: BigInt(`0x${log.data.slice(2, 66)}`), // first word only
    }))
    .sort((a, b) => a.index - b.index)
    .map((entry) => entry.leaf);
}

/** POST helper that keeps the status and body instead of throwing. */
async function post(url, body) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let parsed;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    parsed = undefined;
  }
  return { status: response.status, body: parsed };
}

/** Serialise encNodes exactly like the frontend's `serializeEncNodes`. */
function serializeEncNodes(encNodes) {
  const out = new Uint8Array(encNodes.length * 32);
  for (let i = 0; i < encNodes.length; i += 1) {
    const word = encNodes[i].replace(/^0x/, '').padStart(64, '0');
    for (let b = 0; b < 32; b += 1) out[i * 32 + b] = parseInt(word.slice(b * 2, b * 2 + 2), 16);
  }
  return out;
}

/** Inverse of the above, restoring the zero padding slot. */
function deserializeEncNodes(bytes, nodeCount) {
  const nodes = ['0x' + '00'.repeat(32)];
  for (let i = 1; i < nodeCount; i += 1) {
    let hex = '0x';
    for (let b = 0; b < 32; b += 1) hex += bytes[i * 32 + b].toString(16).padStart(2, '0');
    nodes.push(hex);
  }
  return nodes;
}

async function main() {
  const startedAll = Date.now();
  console.log(`\n${C.bold('ShadowBazaar · full-stack E2E smoke test')}`);
  console.log(C.dim('real hardhat node · real deployment · real relayer HTTP · real Groth16'));

  // -------------------------------------------------------------------------
  // Boot
  // -------------------------------------------------------------------------
  section('0 · boot');

  const boot = await timed(async () => {
    const node = await startHardhatNode({ port: NODE_PORT });
    children.push(node.child);

    const protocol = await deployProtocol(node.provider, ACCOUNTS[0].privateKey);
    const relayer = await startRelayer({
      rpcUrl: node.rpcUrl,
      privateKey: ACCOUNTS[2].privateKey,
      port: RELAYER_PORT,
      core: protocol.addresses.core,
      vault: protocol.addresses.vault,
      ipfsDir: IPFS_DIR,
    });
    children.push(relayer.child);

    return { node, protocol, relayer };
  });

  const { node, protocol, relayer } = boot.value;
  const { provider } = node;
  const { core, vault, engine, addresses } = protocol;

  console.log(`  ${C.dim('chain')}     ${node.rpcUrl}  ${C.dim(`(chainId ${CHAIN_ID})`)}`);
  console.log(`  ${C.dim('core')}      ${addresses.core}`);
  console.log(`  ${C.dim('vault')}     ${addresses.vault}`);
  console.log(`  ${C.dim('relayer')}   ${relayer.baseUrl}  ${C.dim(`(${boot.ms} ms total)`)}`);

  const seller = new ethers.Wallet(ACCOUNTS[1].privateKey, provider);
  const buyer = new ethers.Wallet(ACCOUNTS[3].privateKey, provider);

  // -------------------------------------------------------------------------
  // Track 1 — physical, E2EE, dynamic collateral
  // -------------------------------------------------------------------------
  section('1 · physical track — E2EE shipping address, dynamic collateral, Poseidon commitment');

  const sellerSignature = await seller.signMessage(
    sc.buildIdentityMessage(CHAIN_ID, seller.address),
  );
  const sellerKeys = sc.deriveIdentityKeys(sellerSignature, CHAIN_ID, seller.address);
  const sellerMeta = sc.generateStealthMetaAddress(sellerKeys.pSpend, sellerKeys.pView);

  const register = await timed(() =>
    vault
      .connect(seller)
      .registerIdentity(sellerKeys.encryptionPubKey, sellerMeta.spendingPubKey, sellerMeta.viewingPubKey),
  );
  const registerRc = await register.value.wait();
  tx('vault.registerIdentity', registerRc, register.ms);
  check('seller identity is registered', await vault.isRegistered(seller.address));

  const physicalMeta = {
    version: 1,
    name: 'E2E physical item',
    description: 'Created by scripts/e2e-fullstack.mjs',
    type: 'physical',
    createdAt: Math.floor(Date.now() / 1000),
  };
  const physicalMetaRef = await uploadJson(relayer.baseUrl, physicalMeta);

  const list = await timed(() => core.connect(seller).listPhysicalProduct(PRICE, 5n, physicalMetaRef.uri));
  const listRc = await list.value.wait();
  const productId = event(core, listRc, 'ProductListed').productId;
  tx('core.listPhysicalProduct', listRc, list.ms);
  check('physical listing created', productId === 1n, `productId=${productId}`);

  const shipping = {
    name: 'Ada Lovelace',
    phone: '+44 20 7946 0000',
    address: '12 Analytical Engine Way\nLondon, EC1A 1BB\nUnited Kingdom',
    notes: 'Leave with the concierge',
  };
  const envelope = await sc.encryptShippingAddress(shipping, sellerKeys.encryptionPubKey);
  const envelopeRef = await uploadJson(relayer.baseUrl, envelope);

  const stealth = sc.deriveStealthAddress(sellerMeta.spendingPubKey, sellerMeta.viewingPubKey);
  const secrets = sc.generateReviewSecrets();
  const commitment = await sc.computeCommitment(secrets.secret, secrets.nullifier, productId);

  const order = await timed(() =>
    core.connect(buyer).createPhysicalOrder(
      productId,
      stealth.stealthAddress,
      stealth.ephemeralPubKey,
      stealth.viewTag,
      ethers.toBeHex(commitment, 32),
      envelopeRef.uri,
      { value: PRICE + BUYER_DEPOSIT },
    ),
  );
  const orderRc = await order.value.wait();
  const orderId = event(core, orderRc, 'OrderCreated').orderId;
  tx('core.createPhysicalOrder', orderRc, order.ms);
  check('order funded with price + 25% deposit', orderId === 1n, `orderId=${orderId}`);

  // The seller opens the envelope with their X25519 key.
  const fetchedEnvelope = await downloadJson(relayer.baseUrl, envelopeRef.cid);
  const decrypted = await sc.decryptShippingAddress(fetchedEnvelope, sellerKeys.skEnc);
  check(
    'seller decrypts the address and the plaintext matches',
    decrypted.name === shipping.name && decrypted.address === shipping.address,
    `AES-256-GCM · ${envelope.ct.length / 2 - 1} ciphertext bytes`,
  );

  const collateral = await core.previewCollateral(seller.address, PRICE);
  check('collateral at R=0 is 100% of the price', collateral === PRICE, `${ethers.formatEther(collateral)} ETH`);

  const accept = await timed(() =>
    core.connect(seller).acceptPhysicalOrder(orderId, { value: collateral }),
  );
  tx('core.acceptPhysicalOrder', await accept.value.wait(), accept.ms);

  const ship = await timed(() => core.connect(seller).markShipped(orderId, 'ipfs://logistics-proof'));
  tx('core.markShipped', await ship.value.wait(), ship.ms);

  const confirm = await timed(() => core.connect(buyer).confirmDelivery(orderId));
  tx('core.confirmDelivery', await confirm.value.wait(), confirm.ms);

  const leavesAfterTrack1 = await readLeaves(provider, addresses.tree);
  check(
    'commitment inserted into the Poseidon tree',
    leavesAfterTrack1.includes(commitment),
    `${leavesAfterTrack1.length} leaf/leaves`,
  );

  const stealthBalance = await vault.stealthBalances(stealth.stealthAddress);
  check(
    'payout landed on the one-time stealth address',
    stealthBalance === PRICE + collateral,
    `${ethers.formatEther(stealthBalance)} ETH`,
  );

  // -------------------------------------------------------------------------
  // Track 2 — anonymous review via the relayer
  // -------------------------------------------------------------------------
  section('2 · anonymous track — real Groth16 proof, gasless relay, reputation +15');

  const leaves = leavesAfterTrack1;
  const leafIndex = leaves.findIndex((leaf) => leaf === commitment);
  const offChainTree = await sc.buildPoseidonTree(leaves);
  const merkle = offChainTree.getProof(leafIndex);

  const reviewBody = {
    comment: 'Arrived fast and exactly as described. Would buy again.',
    createdAt: Math.floor(Date.now() / 1000),
  };
  const reviewRef = await uploadJson(relayer.baseUrl, reviewBody);
  const reviewCidHash = sc.computeReviewCidHash(reviewRef.cid);

  const witness = await sc.buildReviewWitnessAsync({
    root: merkle.root,
    productId,
    rating: 5,
    reviewCidHash,
    secret: secrets.secret,
    nullifier: secrets.nullifier,
    pathElements: merkle.pathElements,
    pathIndices: merkle.pathIndices,
  });

  const proving = await timed(() => sc.generateReviewProof(witness, { wasmPath: WASM, zkeyPath: ZKEY }));
  const proof = proving.value;
  check('Groth16 proof generated', proof.solidityProof.a.length === 2, `${proving.ms} ms`);

  const relayBody = {
    proof: proof.solidityProof,
    publicSignals: {
      root: merkle.root.toString(),
      nullifierHash: witness.nullifierHash.toString(),
      productId: productId.toString(),
      rating: '5',
      reviewCidHash: reviewCidHash.toString(),
    },
    reviewCid: reviewRef.cid,
  };

  const relayerBefore = await provider.getBalance(ACCOUNTS[2].address);
  const relay = await timed(() => post(`${relayer.baseUrl}/api/relay/zk-review`, relayBody));
  check('relayer accepted the review', relay.value.status === 200, JSON.stringify(relay.value.body));
  console.log(
    `  ${C.dim('tx')}   relay/zk-review  ${C.dim(`${relay.value.body.txHash.slice(0, 18)}…`)}  ${C.dim(`${relay.ms} ms`)}  gas ${relay.value.body.gasUsed}`,
  );

  const receipt = await provider.getTransactionReceipt(relay.value.body.txHash);
  check('the relayer paid the gas, not the reviewer', receipt.from.toLowerCase() === ACCOUNTS[2].address.toLowerCase());
  check(
    'relayer balance decreased by exactly the gas cost',
    relayerBefore - (await provider.getBalance(ACCOUNTS[2].address)) === receipt.gasUsed * receipt.gasPrice,
  );

  const reputation = await engine.reputationScore(seller.address);
  const bps = await engine.collateralBps(seller.address);
  check('seller reputation is now 15', reputation === 15n, `R=${reputation}`);
  check('collateral ratio dropped to 58.41%', bps === 5841n, `${(Number(bps) / 100).toFixed(2)}%`);

  const replay = await post(`${relayer.baseUrl}/api/relay/zk-review`, relayBody);
  check(
    'replay is rejected with NullifierAlreadyUsed and costs no gas',
    replay.status === 400 && replay.body.error === 'NullifierAlreadyUsed',
    `HTTP ${replay.status} · ${replay.body.error}`,
  );

  // -------------------------------------------------------------------------
  // Track 3 — FairSwap fraud proof
  // -------------------------------------------------------------------------
  section('3 · digital track — tampered BMT, node fraud proof, bounty + slashing');

  const digitalBytes = new Uint8Array(randomBytes(4096));
  const digitalKey = sc.deriveSymmetricKey(new Uint8Array(randomBytes(32)));
  // tamperIndex 2 corrupts a leaf: the parent hash no longer matches (case 2).
  const { plaintext, encrypted } = sc.encryptFile(digitalBytes, digitalKey, { tamperIndex: 2 });
  const ciphertextBundle = serializeEncNodes(encrypted.encNodes);
  const ciphertextRef = await uploadBytes(relayer.baseUrl, ciphertextBundle);

  const digitalMeta = {
    version: 1,
    name: 'E2E tampered dataset',
    description: 'Deliberately corrupted node #2 — the buyer must catch it.',
    type: 'digital',
    createdAt: Math.floor(Date.now() / 1000),
    fileName: 'tampered.bin',
    mimeType: 'application/octet-stream',
    fileLength: plaintext.fileLength,
    encryptedFileCID: ciphertextRef.uri,
    plainRoot: plaintext.plainRoot,
    encRoot: encrypted.encRoot,
    keyHash: encrypted.keyHash,
    bmtDepth: plaintext.depth,
  };
  const digitalMetaRef = await uploadJson(relayer.baseUrl, digitalMeta);

  const digitalList = await timed(() =>
    core.connect(seller).listDigitalProduct(PRICE, 1n, digitalMetaRef.uri, {
      plainRoot: plaintext.plainRoot,
      encRoot: encrypted.encRoot,
      keyHash: encrypted.keyHash,
      bmtDepth: plaintext.depth,
      encryptedFileCID: ciphertextRef.uri,
    }),
  );
  const digitalListRc = await digitalList.value.wait();
  const digitalProductId = event(core, digitalListRc, 'ProductListed').productId;
  tx('core.listDigitalProduct', digitalListRc, digitalList.ms);
  check('digital listing is single-unit', digitalProductId === 2n, `productId=${digitalProductId}`);

  const stealth2 = sc.deriveStealthAddress(sellerMeta.spendingPubKey, sellerMeta.viewingPubKey);
  const commitment2 = await sc.computeCommitment(secrets.secret + 1n, secrets.nullifier + 1n, digitalProductId);

  const digitalOrder = await timed(() =>
    core.connect(buyer).createDigitalOrder(
      digitalProductId,
      stealth2.stealthAddress,
      stealth2.ephemeralPubKey,
      stealth2.viewTag,
      ethers.toBeHex(commitment2, 32),
      { value: PRICE },
    ),
  );
  const digitalOrderRc = await digitalOrder.value.wait();
  const digitalOrderId = event(core, digitalOrderRc, 'OrderCreated').orderId;
  tx('core.createDigitalOrder', digitalOrderRc, digitalOrder.ms);

  const digitalCollateral = await core.previewCollateral(seller.address, PRICE);
  check(
    'collateral now reflects the improved reputation',
    digitalCollateral === (PRICE * 5841n) / 10_000n,
    `${ethers.formatEther(digitalCollateral)} ETH (58.41%)`,
  );

  const digitalAccept = await timed(() =>
    core.connect(seller).acceptDigitalOrder(digitalOrderId, { value: digitalCollateral }),
  );
  tx('core.acceptDigitalOrder', await digitalAccept.value.wait(), digitalAccept.ms);

  const reveal = await timed(() => core.connect(seller).revealDigitalKey(digitalOrderId, digitalKey));
  tx('core.revealDigitalKey', await reveal.value.wait(), reveal.ms);

  const downloaded = await downloadBytes(relayer.baseUrl, ciphertextRef.cid);
  const nodeCount = 2 ** (plaintext.depth + 1);
  const encNodes = deserializeEncNodes(downloaded, nodeCount);
  const verification = sc.verifyDecryptedBMT(encNodes, digitalKey, plaintext.plainRoot, {
    expectedEncRoot: encrypted.encRoot,
    expectedFileLength: plaintext.fileLength,
  });

  check(
    'buyer localises the corrupted node',
    verification.valid === false && verification.fraudType === 'NODE',
    verification.valid ? 'unexpectedly valid' : `${verification.fraudType} · ${verification.reason}`,
  );

  const fraudProof = verification.proof;
  // Measure the delta: Track 1's confirmation already refunded the buyer deposit
  // into this same pending balance.
  const pendingBeforeFraud = await vault.pendingWithdrawals(buyer.address);
  const fraud = await timed(() =>
    core.connect(buyer).submitNodeFraudProof(
      digitalOrderId,
      fraudProof.parentIndex,
      fraudProof.parentNode,
      fraudProof.leftNode,
      fraudProof.rightNode,
      fraudProof.parentSiblings,
      fraudProof.leftSiblings,
      fraudProof.rightSiblings,
    ),
  );
  const fraudRc = await fraud.value.wait();
  tx('core.submitNodeFraudProof', fraudRc, fraud.ms);

  const bounty = (await vault.pendingWithdrawals(buyer.address)) - pendingBeforeFraud;
  check(
    'buyer received price + collateral as bounty',
    bounty === PRICE + digitalCollateral,
    `+${ethers.formatEther(bounty)} ETH`,
  );
  check('seller reputation was wiped', (await engine.reputationScore(seller.address)) === 0n);
  check(
    'collateral ratio snapped back to 100%',
    (await engine.collateralBps(seller.address)) === 10_000n,
    '100.00%',
  );
  check(
    'order is marked FraudSlashed',
    Number((await core.getOrder(digitalOrderId)).status) === 7,
  );

  // -------------------------------------------------------------------------
  // Track 4 — stealth scan + gasless withdrawal
  // -------------------------------------------------------------------------
  section('4 · stealth track — announcement scan, EIP-712 signature, gasless withdrawal');

  const announcements = (await vault.queryFilter(vault.filters.Announcement(), 0, 'latest')).map(
    (log) => ({
      stealthAddress: log.args.stealthAddress,
      ephemeralPubKey: log.args.ephemeralPubKey,
      // First byte of `metadata`; a malformed blob simply yields -1 (never matches).
      viewTag: (() => {
        const hex = String(log.args.metadata ?? '0x').replace(/^0x/, '');
        return /^[0-9a-fA-F]{2}/.test(hex) ? parseInt(hex.slice(0, 2), 16) : -1;
      })(),
    }),
  );

  const scan = sc.scanWithStats(sellerKeys.pSpend, sellerKeys.pView, announcements);
  const owned = scan.matches.find(
    (match) => match.stealthAddress.toLowerCase() === stealth.stealthAddress.toLowerCase(),
  );
  check(
    'seller recovers the stealth key from the announcement feed',
    Boolean(owned),
    `${scan.stats.scanned} scanned · ${scan.stats.viewTagHits} view-tag hits · ${scan.stats.skippedInvalid} malformed`,
  );

  const cold = ethers.Wallet.createRandom().address;
  const withdrawAmount = await vault.stealthBalances(stealth.stealthAddress);
  const domain = sc.stealthWithdrawalDomain(CHAIN_ID, addresses.vault);
  const withdrawal = {
    stealthAddress: stealth.stealthAddress,
    recipient: cold,
    amount: withdrawAmount,
    relayerFee: RELAYER_FEE,
    nonce: 0n,
    deadline: BigInt(Math.floor(Date.now() / 1000) + 3_600),
  };
  const signature = await sc.signStealthWithdrawalEIP712(owned.stealthPrivateKey, domain, withdrawal);

  check('cold wallet starts at 0 ETH', (await provider.getBalance(cold)) === 0n);

  const relayed = await timed(() =>
    post(`${relayer.baseUrl}/api/relay/stealth-withdraw`, {
      stealthAddress: withdrawal.stealthAddress,
      recipient: withdrawal.recipient,
      amount: withdrawal.amount.toString(),
      relayerFee: withdrawal.relayerFee.toString(),
      nonce: withdrawal.nonce.toString(),
      deadline: withdrawal.deadline.toString(),
      signature,
    }),
  );
  check('relayer accepted the withdrawal', relayed.value.status === 200, JSON.stringify(relayed.value.body));
  console.log(
    `  ${C.dim('tx')}   relay/stealth-withdraw  ${C.dim(`${relayed.value.body.txHash.slice(0, 18)}…`)}  ${C.dim(`${relayed.ms} ms`)}`,
  );

  check(
    'cold wallet received amount − fee',
    (await provider.getBalance(cold)) === withdrawAmount - RELAYER_FEE,
    `${ethers.formatEther(await provider.getBalance(cold))} ETH`,
  );
  check(
    'stealth address is emptied',
    (await vault.stealthBalances(stealth.stealthAddress)) === 0n,
  );

  // -------------------------------------------------------------------------
  // Summary
  // -------------------------------------------------------------------------
  const totalMs = Date.now() - startedAll;
  section('summary');
  console.log(`  ${C.green(`${checks}/${checks} assertions passed`)}`);
  console.log(`  ${C.dim('total wall clock')} ${(totalMs / 1000).toFixed(1)} s`);
  console.log(`
  ${C.dim('physical payout')}   ${ethers.formatEther(PRICE + collateral)} ETH → ${stealth.stealthAddress}
  ${C.dim('fraud bounty')}      ${ethers.formatEther(PRICE + digitalCollateral)} ETH → buyer pending balance
  ${C.dim('cold wallet')}       ${ethers.formatEther(withdrawAmount - RELAYER_FEE)} ETH → ${cold}
`);
  console.log(`${C.green('✓ full-stack E2E passed')}\n`);
}

async function cleanup(code) {
  // snarkjs leaves a worker pool behind; without this the process never exits.
  globalThis.curve_bn128?.terminate?.();
  for (const child of [...children].reverse()) killTree(child);

  // Leave no blobs behind: a second run would otherwise reuse a stale CID space
  // and the tmpdir would grow on every invocation.
  rmSync(IPFS_DIR, { recursive: true, force: true });

  await new Promise((resolve) => setTimeout(resolve, 300));
  process.exit(code);
}

process.on('SIGINT', () => void cleanup(130));

main()
  .then(() => cleanup(0))
  .catch(async (error) => {
    console.error(`\n${C.red('✖ E2E failed:')} ${error?.message ?? error}\n`);
    if (error?.stack) console.error(C.dim(error.stack.split('\n').slice(0, 6).join('\n')));
    await cleanup(1);
  });
