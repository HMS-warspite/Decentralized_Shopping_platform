/**
 * Phase 4 integration suite — real chain, real HTTP, no mocks.
 *
 * The suite boots `hardhat node`, deploys the compiled protocol bytecode over
 * JSON-RPC, starts the Express app on an ephemeral port and drives it with
 * `fetch`. Every assertion therefore covers the full path:
 *
 *   HTTP -> Zod -> off-chain checks -> `.staticCall()` -> serial queue -> EVM
 *
 * The `curve_bn128` worker pool snarkjs keeps alive is terminated in `afterAll`,
 * otherwise vitest would hang after reporting success.
 */

import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Contract,
  JsonRpcProvider,
  Wallet,
  formatEther,
  keccak256,
  parseEther,
  randomBytes,
  toBeHex,
} from 'ethers';

import {
  SNARK_SCALAR_FIELD,
  buildIdentityMessage,
  buildPoseidonTree,
  buildReviewWitnessAsync,
  computeCommitment,
  computeNullifierHash,
  computeReviewCidHash,
  deriveIdentityKeys,
  deriveStealthAddress,
  generateReviewProof,
  generateReviewSecrets,
  generateStealthMetaAddress,
  scanAndRecoverStealthKey,
  signStealthWithdrawalEIP712,
  stealthWithdrawalDomain,
  type GeneratedReviewProof,
  type StealthAnnouncement,
} from '@shadow-bazaar/shared-crypto';

import { createApp, createRelayerContext, type RelayerContext } from '../src/app';
import { loadConfig } from '../src/config';
import { IpfsDevStore, stableStringify } from '../src/services/ipfsDev';
import {
  ACCOUNTS,
  CHAIN_ID,
  CIRCUITS_ARTIFACTS_DIR,
  CONTRACTS_DIR,
  deployProtocol,
  loadArtifact,
  startHardhatNode,
  type DeployedProtocol,
  type HardhatNodeHandle,
} from './helpers/chain';

const PORT = 18545;
const PRICE = parseEther('1');
const BUYER_DEPOSIT = PRICE / 4n;
const ACCEPT_TIMEOUT = 86_400;
const RELAYER_FEE = 1_000n; // 1000 wei, above the configured minimum
const WASM_PATH = path.join(CIRCUITS_ARTIFACTS_DIR, 'AnonymousReview.wasm');
const ZKEY_PATH = path.join(CIRCUITS_ARTIFACTS_DIR, 'AnonymousReview_final.zkey');
const EPHEMERAL_KEY = `0x02${'4'.repeat(64)}`;

/** Random BN254 field element (commitments must stay inside the scalar field). */
function randomFieldElement(): bigint {
  return BigInt(keccak256(randomBytes(32))) % SNARK_SCALAR_FIELD;
}

let node: HardhatNodeHandle;
let protocol: DeployedProtocol;
let provider: JsonRpcProvider;
let server: Server;
let baseUrl: string;
let ctx: RelayerContext;

// No TypeChain in this repo (see packages/contracts): contract handles are
// intentionally loose, behaviour is covered by the assertions themselves.
let core: any;
let vault: any;
let tree: any;

let deployer: Wallet;
let seller: Wallet;
let buyer: Wallet;
let relayer: Wallet;

let sellerMeta: ReturnType<typeof generateStealthMetaAddress>;
let sellerKeys: ReturnType<typeof deriveIdentityKeys>;

/** Small helper around `fetch` that returns `{ status, body }`. */
async function call(
  method: 'GET' | 'POST',
  pathname: string,
  body?: unknown,
): Promise<{ status: number; body: any }> {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  const parsed = text.length > 0 && response.headers.get('content-type')?.includes('json')
    ? JSON.parse(text)
    : text;
  return { status: response.status, body: parsed };
}

/** Wallet connected to the node. */
function walletFor(key: string): Wallet {
  return new Wallet(key, provider);
}

/** All leaves currently in the on-chain Poseidon tree, in insertion order. */
async function readLeaves(): Promise<bigint[]> {
  const logs = await tree.queryFilter(tree.filters.LeafInserted(), 0, 'latest');
  return logs.map((log: any) => BigInt(log.args.leaf));
}

/** List a physical product as `seller` and return its id. */
async function listProduct(stock = 10, price = PRICE): Promise<bigint> {
  const productId = await core.nextProductId();
  await (await core.connect(seller).listPhysicalProduct(price, stock, 'ipfs://meta')).wait();
  return productId;
}

/** Reserve an order and drive it to `Completed`, paying into `stealthAddress`. */
async function settleOrder(
  productId: bigint,
  stealthAddress: string,
  ephemeralPubKey = EPHEMERAL_KEY,
  viewTag = 0,
): Promise<bigint> {
  const orderId = await core.nextOrderId();
  // On-chain this is a bytes32, so ethers needs the padded hex form.
  const commitment = toBeHex(randomFieldElement(), 32);

  await (
    await core
      .connect(buyer)
      .createPhysicalOrder(productId, stealthAddress, ephemeralPubKey, viewTag, commitment, 'ipfs://shipping', {
        value: PRICE + BUYER_DEPOSIT,
      })
  ).wait();

  const collateral = await core.previewCollateral(seller.address, PRICE);
  await (await core.connect(seller).acceptPhysicalOrder(orderId, { value: collateral })).wait();
  await (await core.connect(seller).markShipped(orderId, 'ipfs://proof')).wait();
  await (await core.connect(buyer).confirmDelivery(orderId)).wait();

  return orderId;
}

/**
 * Build a real Groth16 proof for a fresh commitment.
 *
 * The commitment is inserted by settling an order, so the proof is a genuine
 * membership proof over the live on-chain tree.
 */
async function buildReviewFixture(rating = 5): Promise<{
  proof: GeneratedReviewProof;
  body: { proof: any; publicSignals: Record<string, string>; reviewCid: string };
  nullifierHash: bigint;
  productId: bigint;
  commitment: bigint;
  leafIndex: number;
  sellerBefore: bigint;
}> {
  const productId = await listProduct();
  const secrets = generateReviewSecrets();
  const commitmentBig = await computeCommitment(secrets.secret, secrets.nullifier, productId);
  const commitment = toBeHex(commitmentBig, 32);

  const stealth = deriveStealthAddress(sellerMeta.spendingPubKey, sellerMeta.viewingPubKey);
  const orderId = await core.nextOrderId();

  await (
    await core
      .connect(buyer)
      .createPhysicalOrder(
        productId,
        stealth.stealthAddress,
        stealth.ephemeralPubKey,
        stealth.viewTag,
        commitment,
        'ipfs://shipping',
        { value: PRICE + BUYER_DEPOSIT },
      )
  ).wait();

  const collateral = await core.previewCollateral(seller.address, PRICE);
  await (await core.connect(seller).acceptPhysicalOrder(orderId, { value: collateral })).wait();
  await (await core.connect(seller).markShipped(orderId, 'ipfs://proof')).wait();
  await (await core.connect(buyer).confirmDelivery(orderId)).wait();

  const leaves = await readLeaves();
  const leafIndex = leaves.findIndex((leaf) => leaf === commitmentBig);
  if (leafIndex < 0) throw new Error('commitment was not inserted into the tree');

  const offChainTree = await buildPoseidonTree(leaves);
  const merkleProof = offChainTree.getProof(leafIndex);
  const reviewCid = `QmRelayerReview${leafIndex}${Date.now()}`;
  const reviewCidHash = computeReviewCidHash(reviewCid);

  const witness = await buildReviewWitnessAsync({
    root: merkleProof.root,
    productId,
    rating,
    reviewCidHash,
    secret: secrets.secret,
    nullifier: secrets.nullifier,
    pathElements: merkleProof.pathElements,
    pathIndices: merkleProof.pathIndices,
  });

  const proof = await generateReviewProof(witness, { wasmPath: WASM_PATH, zkeyPath: ZKEY_PATH });
  const nullifierHash = await computeNullifierHash(secrets.nullifier, productId);

  return {
    proof,
    body: {
      proof: proof.solidityProof,
      publicSignals: {
        root: merkleProof.root.toString(),
        nullifierHash: nullifierHash.toString(),
        productId: productId.toString(),
        rating: String(rating),
        reviewCidHash: reviewCidHash.toString(),
      },
      reviewCid,
    },
    nullifierHash,
    productId,
    commitment: commitmentBig,
    leafIndex,
    sellerBefore: await (await new Contract(
      protocol.engineAddress,
      loadArtifact('contracts/ReputationEngine.sol', 'ReputationEngine').abi,
      provider,
    ).reputationScore(seller.address)) as bigint,
  };
}

/**
 * Create a stealth balance for `seller` and return everything needed to spend it.
 */
async function createStealthBalance(amount = PRICE): Promise<{
  stealthAddress: string;
  stealthPrivateKey: string;
  balance: bigint;
  announcement: StealthAnnouncement;
}> {
  const productId = await listProduct(10, amount);
  const derived = deriveStealthAddress(sellerMeta.spendingPubKey, sellerMeta.viewingPubKey);
  await settleOrder(productId, derived.stealthAddress, derived.ephemeralPubKey, derived.viewTag);

  const balance = await vault.stealthBalances(derived.stealthAddress);
  const announcement: StealthAnnouncement = {
    stealthAddress: derived.stealthAddress,
    ephemeralPubKey: derived.ephemeralPubKey,
    viewTag: derived.viewTag,
  };
  const [recovered] = scanAndRecoverStealthKey(sellerKeys.pSpend, sellerKeys.pView, [announcement]);

  return {
    stealthAddress: derived.stealthAddress,
    stealthPrivateKey: recovered.stealthPrivateKey,
    balance,
    announcement,
  };
}

beforeAll(async () => {
  // Fail with an actionable message rather than a confusing ENOENT.
  try {
    readFileSync(path.join(CONTRACTS_DIR, 'artifacts/contracts/ShadowBazaarCore.sol/ShadowBazaarCore.json'));
  } catch {
    throw new Error(
      'compiled artifacts missing — run `pnpm --filter @shadow-bazaar/contracts compile` first',
    );
  }

  node = await startHardhatNode(PORT);
  provider = node.provider;
  protocol = await deployProtocol(provider);

  const coreArtifact = loadArtifact('contracts/ShadowBazaarCore.sol', 'ShadowBazaarCore');
  const vaultArtifact = loadArtifact('contracts/StealthEscrowVault.sol', 'StealthEscrowVault');
  const treeArtifact = loadArtifact('contracts/IncrementalPoseidonTree.sol', 'IncrementalPoseidonTree');

  deployer = walletFor(ACCOUNTS.deployer);
  seller = walletFor(ACCOUNTS.seller);
  buyer = walletFor(ACCOUNTS.buyer);
  relayer = walletFor(ACCOUNTS.relayer);

  core = new Contract(protocol.coreAddress, coreArtifact.abi, provider);
  vault = new Contract(protocol.vaultAddress, vaultArtifact.abi, provider);
  tree = new Contract(protocol.treeAddress, treeArtifact.abi, provider);

  // Seller identity, derived exactly as the frontend does.
  const signature = await seller.signMessage(buildIdentityMessage(CHAIN_ID, seller.address));
  sellerKeys = deriveIdentityKeys(signature, CHAIN_ID, seller.address);
  sellerMeta = generateStealthMetaAddress(sellerKeys.pSpend, sellerKeys.pView);
  await (
    await vault
      .connect(seller)
      .registerIdentity(sellerKeys.encryptionPubKey, sellerMeta.spendingPubKey, sellerMeta.viewingPubKey)
  ).wait();

  // Rate limiting stays off: the suite deliberately fires concurrent bursts.
  const config = loadConfig(
    {
      RPC_URL: node.rpcUrl,
      RELAYER_PRIVATE_KEY: ACCOUNTS.relayer,
      CORE_ADDRESS: protocol.coreAddress,
      VAULT_ADDRESS: protocol.vaultAddress,
      MIN_RELAYER_FEE: RELAYER_FEE.toString(),
      RATE_LIMIT_ENABLED: 'false',
      // Larger than the store cap so the store's own 5 MB check is what fires.
      JSON_BODY_LIMIT: '16mb',
      IPFS_DEV_DIR: path.join(CONTRACTS_DIR, '.relayer-ipfs-test'),
    },
    CONTRACTS_DIR,
  );

  ctx = await createRelayerContext(config);
  const app = createApp(ctx);

  server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('failed to bind test server');
  baseUrl = `http://127.0.0.1:${address.port}`;
}, 180_000);

afterAll(async () => {
  // snarkjs leaves a worker pool behind; without this vitest never exits.
  (globalThis as any).curve_bn128?.terminate?.();

  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (node) await node.stop();
}, 60_000);

// ---------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------
describe('GET /api/health', () => {
  it('reports the live chain, relayer identity and both contract addresses', async () => {
    const { status, body } = await call('GET', '/api/health');

    expect(status).toBe(200);
    expect(body.status).toBe('ok');
    expect(body.chainId).toBe(CHAIN_ID);
    expect(body.relayerAddress).toBe(relayer.address);
    expect(body.coreAddress).toBe(protocol.coreAddress);
    expect(body.vaultAddress).toBe(protocol.vaultAddress);
    expect(Number(body.relayerBalanceEth)).toBeGreaterThan(0);
    // The relayer is a plain hot wallet: no special balance beyond gas money.
    expect(body.relayerBalanceEth).toBe(formatEther(await provider.getBalance(relayer.address)));
  });
});

// ---------------------------------------------------------------------------
// ZK anonymous review relay
// ---------------------------------------------------------------------------
describe('POST /api/relay/zk-review', () => {
  let happy: Awaited<ReturnType<typeof buildReviewFixture>>;
  let spare: Awaited<ReturnType<typeof buildReviewFixture>>;

  beforeAll(async () => {
    happy = await buildReviewFixture(5);
    spare = await buildReviewFixture(5);
  }, 180_000);

  it('relays a real Groth16 proof and updates the seller reputation on-chain', async () => {
    const balanceBefore = await provider.getBalance(relayer.address);

    const { status, body } = await call('POST', '/api/relay/zk-review', happy.body);

    expect(status).toBe(200);
    expect(body.txHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(body.blockNumber).toBeGreaterThan(0);
    expect(Number(body.gasUsed)).toBeGreaterThan(0);

    const receipt = await provider.getTransactionReceipt(body.txHash);
    expect(receipt).not.toBeNull();
    // The gasless property: the relayer paid, not the reviewer.
    expect(receipt!.from).toBe(relayer.address);

    const engine = new Contract(
      protocol.engineAddress,
      loadArtifact('contracts/ReputationEngine.sol', 'ReputationEngine').abi,
      provider,
    );
    // A 5-star review adds +15 to R.
    expect(await engine.reputationScore(seller.address)).toBe(happy.sellerBefore + 15n);
    expect(await core.usedNullifiers(`0x${happy.nullifierHash.toString(16).padStart(64, '0')}`)).toBe(true);

    // The relayer spent gas, and only gas.
    expect(await provider.getBalance(relayer.address)).toBeLessThan(balanceBefore);
  });

  it('rejects a replayed nullifier with the decoded custom error', async () => {
    const balanceBefore = await provider.getBalance(relayer.address);

    const { status, body } = await call('POST', '/api/relay/zk-review', happy.body);

    expect(status).toBe(400);
    expect(body.error).toBe('NullifierAlreadyUsed');
    // staticCall never touches the mempool, so the relayer's balance is exact.
    expect(await provider.getBalance(relayer.address)).toBe(balanceBefore);
  });

  it('rejects a tampered rating (proof no longer matches the public signals)', async () => {
    const balanceBefore = await provider.getBalance(relayer.address);

    const { status, body } = await call('POST', '/api/relay/zk-review', {
      ...spare.body,
      publicSignals: { ...spare.body.publicSignals, rating: '1' },
    });

    expect(status).toBe(400);
    expect(body.error).toBe('InvalidZKProof');
    expect(await provider.getBalance(relayer.address)).toBe(balanceBefore);
  });

  it('rejects a tampered reviewCidHash before any chain call', async () => {
    const balanceBefore = await provider.getBalance(relayer.address);

    const { status, body } = await call('POST', '/api/relay/zk-review', {
      ...spare.body,
      publicSignals: {
        ...spare.body.publicSignals,
        reviewCidHash: (BigInt(spare.body.publicSignals.reviewCidHash) + 1n).toString(),
      },
    });

    expect(status).toBe(400);
    expect(body.error).toBe('ReviewCidHashMismatch');
    expect(await provider.getBalance(relayer.address)).toBe(balanceBefore);
  });

  it('rejects a swapped review body whose hash the proof never committed to', async () => {
    const balanceBefore = await provider.getBalance(relayer.address);

    const { status, body } = await call('POST', '/api/relay/zk-review', {
      ...spare.body,
      reviewCid: 'QmCompletelyDifferentReviewBody',
    });

    expect(status).toBe(400);
    expect(body.error).toBe('ReviewCidHashMismatch');
    expect(await provider.getBalance(relayer.address)).toBe(balanceBefore);
  });

  it('rejects an unknown Merkle root', async () => {
    const balanceBefore = await provider.getBalance(relayer.address);

    const { status, body } = await call('POST', '/api/relay/zk-review', {
      ...spare.body,
      publicSignals: { ...spare.body.publicSignals, root: randomFieldElement().toString() },
    });

    expect(status).toBe(400);
    expect(body.error).toBe('UnknownMerkleRoot');
    expect(await provider.getBalance(relayer.address)).toBe(balanceBefore);
  });

  it('rejects malformed payloads with a 400 before touching the chain', async () => {
    const cases: unknown[] = [
      {},
      { ...spare.body, proof: { ...spare.body.proof, a: ['1'] } },
      { ...spare.body, publicSignals: { ...spare.body.publicSignals, rating: 5 } },
      { ...spare.body, unexpected: true },
      { ...spare.body, reviewCid: '' },
    ];

    for (const payload of cases) {
      const { status, body } = await call('POST', '/api/relay/zk-review', payload);
      expect(status).toBe(400);
      expect(body.error).toBe('InvalidRequest');
    }
  });

  it('serializes two concurrent reviews onto distinct nonces', async () => {
    // Built one at a time: the buyer wallet is a single account, so creating
    // two orders concurrently would race its nonce (the relayer's queue is what
    // this test is about, not the fixture setup).
    const first = await buildReviewFixture(4);
    const second = await buildReviewFixture(5);

    const [a, b] = await Promise.all([
      call('POST', '/api/relay/zk-review', first.body),
      call('POST', '/api/relay/zk-review', second.body),
    ]);

    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(a.body.txHash).not.toBe(b.body.txHash);

    const [txA, txB] = await Promise.all([
      provider.getTransaction(a.body.txHash),
      provider.getTransaction(b.body.txHash),
    ]);
    // Different nonces prove the queue serialised them instead of racing.
    expect(txA!.nonce).not.toBe(txB!.nonce);
    expect(Math.abs(txA!.nonce - txB!.nonce)).toBe(1);
  }, 180_000);
});

// ---------------------------------------------------------------------------
// Stealth withdrawal relay
// ---------------------------------------------------------------------------
describe('POST /api/relay/stealth-withdraw', () => {
  const domain = () => stealthWithdrawalDomain(CHAIN_ID, protocol.vaultAddress);

  it('withdraws to a fresh zero-ETH wallet, paying the fee to the relayer', async () => {
    const balance = await createStealthBalance();
    const cold = Wallet.createRandom();
    const amount = balance.balance;

    const payload = {
      stealthAddress: balance.stealthAddress,
      recipient: cold.address,
      amount,
      relayerFee: RELAYER_FEE,
      nonce: 0n,
      deadline: BigInt(Math.floor(Date.now() / 1000) + 3600),
    };
    const signature = await signStealthWithdrawalEIP712(balance.stealthPrivateKey, domain(), payload);

    expect(await provider.getBalance(cold.address)).toBe(0n);
    const relayerBefore = await provider.getBalance(relayer.address);

    const { status, body } = await call('POST', '/api/relay/stealth-withdraw', {
      stealthAddress: payload.stealthAddress,
      recipient: payload.recipient,
      amount: amount.toString(),
      relayerFee: payload.relayerFee.toString(),
      nonce: payload.nonce.toString(),
      deadline: payload.deadline.toString(),
      signature,
    });

    expect(status).toBe(200);
    expect(body.txHash).toMatch(/^0x[0-9a-f]{64}$/);

    // Recipient got amount - fee, relayer got the fee, stealth account is empty.
    expect(await provider.getBalance(cold.address)).toBe(amount - RELAYER_FEE);
    expect(await vault.stealthBalances(balance.stealthAddress)).toBe(0n);
    expect(await vault.withdrawalNonces(balance.stealthAddress)).toBe(1n);

    // The relayer's net change is (fee - gas), so it must be below fee + start.
    expect(await provider.getBalance(relayer.address)).toBeLessThan(relayerBefore + RELAYER_FEE + 1n);
  });

  it('rejects a replayed nonce with InvalidNonce', async () => {
    const balance = await createStealthBalance();
    const cold = Wallet.createRandom();
    const payload = {
      stealthAddress: balance.stealthAddress,
      recipient: cold.address,
      amount: balance.balance,
      relayerFee: RELAYER_FEE,
      nonce: 0n,
      deadline: BigInt(Math.floor(Date.now() / 1000) + 3600),
    };
    const signature = await signStealthWithdrawalEIP712(balance.stealthPrivateKey, domain(), payload);
    const encoded = {
      stealthAddress: payload.stealthAddress,
      recipient: payload.recipient,
      amount: payload.amount.toString(),
      relayerFee: payload.relayerFee.toString(),
      nonce: '0',
      deadline: payload.deadline.toString(),
      signature,
    };

    expect((await call('POST', '/api/relay/stealth-withdraw', encoded)).status).toBe(200);

    const relayerBefore = await provider.getBalance(relayer.address);
    const replay = await call('POST', '/api/relay/stealth-withdraw', encoded);
    expect(replay.status).toBe(400);
    expect(replay.body.error).toBe('InvalidNonce');
    expect(await provider.getBalance(relayer.address)).toBe(relayerBefore);
  });

  it('rejects an expired deadline with SignatureExpired', async () => {
    const balance = await createStealthBalance();
    const payload = {
      stealthAddress: balance.stealthAddress,
      recipient: Wallet.createRandom().address,
      amount: balance.balance,
      relayerFee: RELAYER_FEE,
      nonce: 0n,
      deadline: 1_000n, // long past
    };
    const signature = await signStealthWithdrawalEIP712(balance.stealthPrivateKey, domain(), payload);

    const { status, body } = await call('POST', '/api/relay/stealth-withdraw', {
      ...payload,
      amount: payload.amount.toString(),
      relayerFee: payload.relayerFee.toString(),
      nonce: '0',
      deadline: payload.deadline.toString(),
      signature,
    });

    expect(status).toBe(400);
    expect(body.error).toBe('SignatureExpired');
  });

  it('rejects a signature from the wrong key without an RPC call', async () => {
    const balance = await createStealthBalance();
    const payload = {
      stealthAddress: balance.stealthAddress,
      recipient: Wallet.createRandom().address,
      amount: balance.balance,
      relayerFee: RELAYER_FEE,
      nonce: 0n,
      deadline: BigInt(Math.floor(Date.now() / 1000) + 3600),
    };
    // Sign with an unrelated key: the EIP-712 digest is valid, the signer is not.
    const forged = await Wallet.createRandom().signTypedData(
      domain(),
      {
        StealthWithdrawal: [
          { name: 'stealthAddress', type: 'address' },
          { name: 'recipient', type: 'address' },
          { name: 'amount', type: 'uint256' },
          { name: 'relayerFee', type: 'uint256' },
          { name: 'nonce', type: 'uint256' },
          { name: 'deadline', type: 'uint256' },
        ],
      },
      payload,
    );

    const relayerBefore = await provider.getBalance(relayer.address);
    const { status, body } = await call('POST', '/api/relay/stealth-withdraw', {
      ...payload,
      amount: payload.amount.toString(),
      relayerFee: payload.relayerFee.toString(),
      nonce: '0',
      deadline: payload.deadline.toString(),
      signature: forged,
    });

    expect(status).toBe(400);
    expect(body.error).toBe('InvalidSignature');
    expect(await provider.getBalance(relayer.address)).toBe(relayerBefore);
  });

  it('rejects a fee below the configured minimum', async () => {
    const balance = await createStealthBalance();
    const payload = {
      stealthAddress: balance.stealthAddress,
      recipient: Wallet.createRandom().address,
      amount: balance.balance,
      relayerFee: RELAYER_FEE - 1n,
      nonce: 0n,
      deadline: BigInt(Math.floor(Date.now() / 1000) + 3600),
    };
    const signature = await signStealthWithdrawalEIP712(balance.stealthPrivateKey, domain(), payload);

    const { status, body } = await call('POST', '/api/relay/stealth-withdraw', {
      ...payload,
      amount: payload.amount.toString(),
      relayerFee: payload.relayerFee.toString(),
      nonce: '0',
      deadline: payload.deadline.toString(),
      signature,
    });

    expect(status).toBe(400);
    expect(body.error).toBe('RelayerFeeTooLow');
  });

  it('rejects an over-balance withdrawal with InsufficientBalance', async () => {
    const balance = await createStealthBalance();
    const payload = {
      stealthAddress: balance.stealthAddress,
      recipient: Wallet.createRandom().address,
      amount: balance.balance + parseEther('1'),
      relayerFee: RELAYER_FEE,
      nonce: 0n,
      deadline: BigInt(Math.floor(Date.now() / 1000) + 3600),
    };
    const signature = await signStealthWithdrawalEIP712(balance.stealthPrivateKey, domain(), payload);

    const { status, body } = await call('POST', '/api/relay/stealth-withdraw', {
      ...payload,
      amount: payload.amount.toString(),
      relayerFee: payload.relayerFee.toString(),
      nonce: '0',
      deadline: payload.deadline.toString(),
      signature,
    });

    expect(status).toBe(400);
    expect(body.error).toBe('InsufficientBalance');
  });

  it('serializes three concurrent withdrawals from distinct stealth addresses', async () => {
    // Sequential setup (one buyer wallet), then three concurrent relay calls.
    const balances = [];
    for (let i = 0; i < 3; i++) balances.push(await createStealthBalance());

    const requests = await Promise.all(
      balances.map(async (balance, index) => {
        const payload = {
          stealthAddress: balance.stealthAddress,
          recipient: Wallet.createRandom().address,
          amount: balance.balance,
          relayerFee: RELAYER_FEE + BigInt(index),
          nonce: 0n,
          deadline: BigInt(Math.floor(Date.now() / 1000) + 3600),
        };
        const signature = await signStealthWithdrawalEIP712(
          balance.stealthPrivateKey,
          domain(),
          payload,
        );
        return {
          payload,
          signature,
          recipient: payload.recipient,
          amount: balance.balance,
          fee: RELAYER_FEE + BigInt(index),
        };
      }),
    );

    const responses = await Promise.all(
      requests.map((request) =>
        call('POST', '/api/relay/stealth-withdraw', {
          stealthAddress: request.payload.stealthAddress,
          recipient: request.payload.recipient,
          amount: request.payload.amount.toString(),
          relayerFee: request.payload.relayerFee.toString(),
          nonce: '0',
          deadline: request.payload.deadline.toString(),
          signature: request.signature,
        }),
      ),
    );

    for (const response of responses) expect(response.status).toBe(200);

    const transactions = await Promise.all(
      responses.map((response) => provider.getTransaction(response.body.txHash)),
    );
    const nonces = transactions.map((tx) => tx!.nonce).sort((a, b) => a - b);
    // Three consecutive nonces: proof that the queue handed them out one at a time.
    expect(new Set(nonces).size).toBe(3);
    expect(nonces[2] - nonces[0]).toBe(2);

    for (const request of requests) {
      expect(await provider.getBalance(request.recipient)).toBe(request.amount - request.fee);
    }
  }, 180_000);
});

// ---------------------------------------------------------------------------
// Offline IPFS stand-in
// ---------------------------------------------------------------------------
describe('/api/ipfs-dev', () => {
  it('stores JSON deterministically and reads it back', async () => {
    const document = { name: 'ShadowBazaar', tags: ['zk', 'fairswap'], nested: { b: 2, a: 1 } };

    const first = await call('POST', '/api/ipfs-dev', { content: document });
    expect(first.status).toBe(201);
    expect(first.body.cid).toMatch(/^local-[0-9a-f]{64}$/);
    expect(first.body.uri).toBe(`ipfs://${first.body.cid}`);

    // Key order must not change the address.
    const second = await call('POST', '/api/ipfs-dev', {
      content: { nested: { a: 1, b: 2 }, tags: ['zk', 'fairswap'], name: 'ShadowBazaar' },
    });
    expect(second.body.cid).toBe(first.body.cid);

    const fetched = await call('GET', `/api/ipfs-dev/${first.body.cid}`);
    expect(fetched.status).toBe(200);
    expect(fetched.body).toEqual(JSON.parse(stableStringify(document)));
  });

  it('round-trips a base64 binary payload byte-for-byte', async () => {
    const bytes = Uint8Array.from({ length: 4096 }, (_, i) => (i * 7) & 0xff);
    const encoded = Buffer.from(bytes).toString('base64');

    const stored = await call('POST', '/api/ipfs-dev', {
      content: encoded,
      encoding: 'base64',
      contentType: 'application/octet-stream',
    });
    expect(stored.status).toBe(201);
    expect(stored.body.size).toBe(bytes.byteLength);

    const response = await fetch(`${baseUrl}/api/ipfs-dev/${stored.body.cid}`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/octet-stream');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
  });

  it('returns 404 for an unknown but well-formed CID', async () => {
    const { status, body } = await call('GET', `/api/ipfs-dev/local-${'0'.repeat(64)}`);
    expect(status).toBe(404);
    expect(body.error).toBe('NotFound');
  });

  it('rejects a malformed CID instead of touching the filesystem', async () => {
    const { status, body } = await call('GET', '/api/ipfs-dev/..%2F..%2Fetc%2Fpasswd');
    expect(status).toBe(400);
    expect(body.error).toBe('InvalidCid');
  });

  it('rejects payloads above the 5 MB cap', async () => {
    const oversized = Buffer.alloc(6 * 1024 * 1024, 7).toString('base64');
    const { status, body } = await call('POST', '/api/ipfs-dev', {
      content: oversized,
      encoding: 'base64',
    });

    expect(status).toBe(413);
    expect(body.error).toBe('PayloadTooLarge');
  }, 60_000);

  it('rejects a base64 request whose content is not a string', async () => {
    const { status, body } = await call('POST', '/api/ipfs-dev', {
      content: { not: 'a string' },
      encoding: 'base64',
    });
    expect(status).toBe(400);
    expect(body.error).toBe('InvalidRequest');
  });
});

// ---------------------------------------------------------------------------
// Unit-level guards for the queue and the store
// ---------------------------------------------------------------------------
describe('supporting services', () => {
  it('serialises jobs even when an earlier one rejects', async () => {
    const { TxSubmitter } = await import('../src/services/txSubmitter');
    const submitter = new TxSubmitter(relayer, provider);
    const order: number[] = [];

    const failing = submitter.send(async () => {
      order.push(1);
      throw new Error('boom');
    });
    const succeeding = submitter.send(async () => {
      order.push(2);
      // Minimal fake response: the queue only awaits `wait()`.
      return {
        hash: '0xdead',
        wait: async () => ({ hash: '0xdead', blockNumber: 7, gasUsed: 21_000n }),
      } as any;
    });

    await expect(failing).rejects.toThrow('boom');
    await expect(succeeding).resolves.toMatchObject({ txHash: '0xdead', blockNumber: 7 });
    expect(order).toEqual([1, 2]);
  });

  it('canonicalises JSON so key order does not change the CID', () => {
    expect(stableStringify({ b: 1, a: 2 })).toBe(stableStringify({ a: 2, b: 1 }));
    expect(stableStringify({ a: [{ z: 1, y: 2 }] })).toBe('{"a":[{"y":2,"z":1}]}');
  });

  it('refuses to canonicalise a circular structure', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => stableStringify(circular)).toThrow(/circular/);
  });

  it('keeps the store bounded by its configured byte cap', async () => {
    const store = new IpfsDevStore({ dir: path.join(CONTRACTS_DIR, '.relayer-ipfs-unit'), maxBytes: 16 });
    await expect(store.putBytes(new Uint8Array(17))).rejects.toThrow(/exceeds/);
    await expect(store.putBytes(new Uint8Array(16))).resolves.toMatchObject({ size: 16 });
  });
});
