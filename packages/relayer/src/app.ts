/**
 * Express application factory.
 *
 * Split from `index.ts` so the integration suite can build the app against a
 * throwaway chain without importing a module that starts listening on import.
 *
 * Contract surface:
 *   GET  /api/health                  service + chain snapshot
 *   POST /api/relay/zk-review         gasless anonymous review
 *   POST /api/relay/stealth-withdraw  gasless EIP-712 stealth withdrawal
 *   POST /api/ipfs-dev                store a blob, returns a deterministic CID
 *   GET  /api/ipfs-dev/:cid           read that blob back
 */

import cors from 'cors';
import { Contract, Interface, JsonRpcProvider, Wallet, formatEther } from 'ethers';
import type { ContractTransactionResponse, InterfaceAbi, Provider, Signer } from 'ethers';
import express from 'express';
import type { Express, NextFunction, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';

import {
  computeReviewCidHash,
  recoverStealthWithdrawalSigner,
  stealthWithdrawalDomain,
  type StealthWithdrawalPayload,
} from '@shadow-bazaar/shared-crypto';

import type { RelayerConfig } from './config';
import { decodeContractError, isInsufficientFunds } from './errors';
import {
  ipfsDevRequestSchema,
  stealthWithdrawRequestSchema,
  zkReviewRequestSchema,
} from './schemas';
import { IpfsDevInvalidCidError, IpfsDevStore, IpfsDevTooLargeError } from './services/ipfsDev';
import { TxSubmitter } from './services/txSubmitter';

/**
 * Minimal ABI used when `deployments.json` is unavailable (e.g. the relayer runs
 * in its own container against an already-deployed protocol). It covers only
 * the relay surface, so error decoding stays useful without the full artifact.
 */
const FALLBACK_CORE_ABI = [
  'function submitAnonymousReview(uint256[2] a, uint256[2][2] b, uint256[2] c, uint256 root, uint256 nullifierHash, uint256 productId, uint256 rating, uint256 reviewCidHash, string reviewCid)',
  'error InvalidRating()',
  'error UnknownMerkleRoot()',
  'error NullifierAlreadyUsed()',
  'error ReviewCidHashMismatch()',
  'error UnknownProduct()',
  'error InvalidZKProof()',
];

const FALLBACK_VAULT_ABI = [
  'function withdrawWithSignature((address stealthAddress, address recipient, uint256 amount, uint256 relayerFee, uint256 nonce, uint256 deadline) w, bytes signature)',
  'error ZeroAddress()',
  'error SignatureExpired()',
  'error InvalidNonce()',
  'error ZeroAmount()',
  'error FeeExceedsAmount()',
  'error InsufficientBalance()',
  'error InvalidSignature()',
  'error EthTransferFailed()',
];

/** Everything a request handler needs, built once at start-up. */
export interface RelayerContext {
  config: RelayerConfig;
  provider: JsonRpcProvider;
  signer: Wallet;
  core: Contract;
  vault: Contract;
  submitter: TxSubmitter;
  ipfs: IpfsDevStore;
  chainId: number;
  relayerAddress: string;
  /** Interfaces used to decode revert data (core first, then vault). */
  interfaces: Interface[];
}

/**
 * Connect to the chain, instantiate the contracts and warm up the caches.
 *
 * @param config Resolved relayer configuration.
 */
export async function createRelayerContext(config: RelayerConfig): Promise<RelayerContext> {
  // `cacheTimeout: -1` disables ethers' 250 ms JSON-RPC dedupe cache. A relayer
  // must never act on a cached nonce or balance: two broadcasts inside the same
  // 250 ms window would otherwise read the same `getTransactionCount` and the
  // second one would be rejected as a nonce collision.
  const provider = new JsonRpcProvider(config.rpcUrl, undefined, { cacheTimeout: -1 });
  const signer = new Wallet(config.relayerPrivateKey, provider);

  // Fail fast on a wrong RPC URL instead of at the first relayed request.
  const network = await provider.getNetwork();
  const chainId = Number(network.chainId);

  const coreAbi = (config.deployments?.abi.core ?? FALLBACK_CORE_ABI) as InterfaceAbi;
  const vaultAbi = (config.deployments?.abi.vault ?? FALLBACK_VAULT_ABI) as InterfaceAbi;

  const core = new Contract(config.coreAddress, coreAbi, signer);
  const vault = new Contract(config.vaultAddress, vaultAbi, signer);

  return {
    config,
    provider,
    signer,
    core,
    vault,
    submitter: new TxSubmitter(signer, provider),
    ipfs: new IpfsDevStore(config.ipfsDev),
    chainId,
    relayerAddress: await signer.getAddress(),
    interfaces: [core.interface, vault.interface],
  };
}

function zodMessage(error: { issues: { path: (string | number)[]; message: string }[] }): string {
  return error.issues
    .map((issue) => (issue.path.length > 0 ? `${issue.path.join('.')}: ${issue.message}` : issue.message))
    .join('; ');
}

/**
 * Translate a thrown relay failure into an HTTP response.
 *
 * Contract reverts are the caller's problem (400). Everything else — node down,
 * RPC timeout, relayer out of gas — is ours (503), and the caller should retry
 * rather than discard a valid proof. The server-side log keeps the raw error so
 * an operator can tell "the node died" from "the wallet is empty".
 */
function respondRelayFailure(
  res: Response,
  error: unknown,
  interfaces: readonly Interface[],
  route: string,
): void {
  const decoded = decodeContractError(error, interfaces);

  if (decoded.isContractRevert) {
    res.status(400).json({ error: decoded.name, message: decoded.message });
    return;
  }

  const reason = isInsufficientFunds(error)
    ? 'relayer wallet cannot pay for gas'
    : 'relay infrastructure unavailable';
  // eslint-disable-next-line no-console -- operators need the raw failure.
  console.error(`[relayer] ${route} failed (${decoded.name}): ${decoded.message}`);

  res.status(503).json({
    error: isInsufficientFunds(error) ? 'RelayerOutOfFunds' : 'RelayUnavailable',
    message: `${reason}; the request was not broadcast, retry later`,
  });
}

/**
 * Build the Express app.
 *
 * @param ctx Live relayer context.
 */
export function createApp(ctx: RelayerContext): Express {
  const app = express();

  app.disable('x-powered-by');
  app.use(
    cors({
      origin: ctx.config.corsOrigin === '*' ? true : ctx.config.corsOrigin.split(',').map((s) => s.trim()),
    }),
  );
  // The IPFS dev endpoint accepts base64 blobs, so the JSON cap has to sit above
  // the blob cap (base64 inflates by ~4/3). The store enforces the real limit.
  app.use(express.json({ limit: ctx.config.bodyLimit }));

  if (ctx.config.rateLimit.enabled) {
    app.use(
      '/api',
      rateLimit({
        windowMs: ctx.config.rateLimit.windowMs,
        limit: ctx.config.rateLimit.max,
        standardHeaders: 'draft-7',
        legacyHeaders: false,
        // Health checks come from monitors and must never be throttled.
        skip: (req) => req.path === '/health',
        message: { error: 'RateLimited', message: 'too many requests, slow down' },
      }),
    );
  }

  // -------------------------------------------------------------------------
  // GET /api/health
  // -------------------------------------------------------------------------
  app.get('/api/health', async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const balance = await ctx.provider.getBalance(ctx.relayerAddress);
      res.json({
        status: 'ok',
        chainId: ctx.chainId,
        relayerAddress: ctx.relayerAddress,
        relayerBalanceEth: formatEther(balance),
        coreAddress: ctx.config.coreAddress,
        vaultAddress: ctx.config.vaultAddress,
      });
    } catch (error) {
      next(error);
    }
  });

  // -------------------------------------------------------------------------
  // POST /api/relay/zk-review
  // -------------------------------------------------------------------------
  app.post('/api/relay/zk-review', async (req: Request, res: Response, next: NextFunction) => {
    const parsed = zkReviewRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'InvalidRequest', message: zodMessage(parsed.error) });
      return;
    }

    const { proof, publicSignals, reviewCid } = parsed.data;
    const args = [
      proof.a,
      proof.b,
      proof.c,
      publicSignals.root,
      publicSignals.nullifierHash,
      publicSignals.productId,
      publicSignals.rating,
      publicSignals.reviewCidHash,
      reviewCid,
    ] as const;

    // Off-chain binding check: the CID hash is cheap to recompute, so a relayer
    // (or a malicious client) cannot swap the review body for another one that
    // the proof never covered. The contract repeats this, we just save the gas.
    const expectedCidHash = computeReviewCidHash(reviewCid);
    if (expectedCidHash !== BigInt(publicSignals.reviewCidHash)) {
      res.status(400).json({
        error: 'ReviewCidHashMismatch',
        message: `keccak256(reviewCid) % p = ${expectedCidHash}, proof commits to ${publicSignals.reviewCidHash}`,
      });
      return;
    }

    const preflight = () => ctx.core.submitAnonymousReview.staticCall(...args);

    // Mandatory zero-cost rehearsal. Everything the contract would reject —
    // forged proof, unknown root, replayed nullifier, mismatched CID — dies
    // here, before a transaction exists.
    try {
      await preflight();
    } catch (error) {
      respondRelayFailure(res, error, ctx.interfaces, 'zk-review preflight');
      return;
    }

    try {
      const submitted = await ctx.submitter.send(async (nonce) => {
        // Re-run the free pre-flight now that we own the nonce slot: a
        // concurrent request may have consumed this nullifier while we queued.
        await preflight();
        return ctx.core.submitAnonymousReview(...args, { nonce }) as Promise<ContractTransactionResponse>;
      });

      res.json({
        txHash: submitted.txHash,
        blockNumber: submitted.blockNumber,
        gasUsed: submitted.gasUsed,
      });
    } catch (error) {
      respondRelayFailure(res, error, ctx.interfaces, 'zk-review submit');
    }
  });

  // -------------------------------------------------------------------------
  // POST /api/relay/stealth-withdraw
  // -------------------------------------------------------------------------
  app.post('/api/relay/stealth-withdraw', async (req: Request, res: Response, next: NextFunction) => {
    const parsed = stealthWithdrawRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'InvalidRequest', message: zodMessage(parsed.error) });
      return;
    }

    const body = parsed.data;
    // Normalised locally so the numeric comparisons below are bigint-vs-bigint.
    // (`StealthWithdrawalPayload` accepts strings for ergonomics at the call
    // site, which would otherwise force a cast before comparing.)
    const payload = {
      stealthAddress: body.stealthAddress,
      recipient: body.recipient,
      amount: BigInt(body.amount),
      relayerFee: BigInt(body.relayerFee),
      nonce: BigInt(body.nonce),
      deadline: BigInt(body.deadline),
    } satisfies Record<keyof StealthWithdrawalPayload, bigint | string>;

    if (payload.relayerFee < ctx.config.minRelayerFee) {
      res.status(400).json({
        error: 'RelayerFeeTooLow',
        message: `relayerFee ${payload.relayerFee} is below the minimum of ${ctx.config.minRelayerFee} wei`,
      });
      return;
    }

    // Local signature check before touching the chain: an obviously forged
    // request should not even cost an RPC round-trip.
    const domain = stealthWithdrawalDomain(ctx.chainId, ctx.config.vaultAddress);
    try {
      const recovered = recoverStealthWithdrawalSigner(domain, payload, body.signature);
      if (recovered.toLowerCase() !== payload.stealthAddress.toLowerCase()) {
        res.status(400).json({
          error: 'InvalidSignature',
          message: `signature recovers ${recovered}, not the stealth address`,
        });
        return;
      }
    } catch (error) {
      res.status(400).json({
        error: 'InvalidSignature',
        message: error instanceof Error ? error.message : 'signature is not decodable',
      });
      return;
    }

    const preflight = () => ctx.vault.withdrawWithSignature.staticCall(payload, body.signature);

    try {
      await preflight();
    } catch (error) {
      respondRelayFailure(res, error, ctx.interfaces, 'stealth-withdraw preflight');
      return;
    }

    try {
      const submitted = await ctx.submitter.send(async (nonce) => {
        await preflight();
        return ctx.vault.withdrawWithSignature(payload, body.signature, {
          nonce,
        }) as Promise<ContractTransactionResponse>;
      });

      res.json({
        txHash: submitted.txHash,
        blockNumber: submitted.blockNumber,
        gasUsed: submitted.gasUsed,
      });
    } catch (error) {
      respondRelayFailure(res, error, ctx.interfaces, 'stealth-withdraw submit');
    }
  });

  // -------------------------------------------------------------------------
  // POST /api/ipfs-dev — deterministic local content-addressed storage
  // -------------------------------------------------------------------------
  app.post('/api/ipfs-dev', async (req: Request, res: Response, next: NextFunction) => {
    const parsed = ipfsDevRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'InvalidRequest', message: zodMessage(parsed.error) });
      return;
    }

    try {
      const { content, encoding, contentType } = parsed.data;
      const entry =
        encoding === 'base64'
          ? await ctx.ipfs.putBytes(
              new Uint8Array(Buffer.from(content as string, 'base64')),
              contentType ?? 'application/octet-stream',
            )
          : await ctx.ipfs.putJson(content);

      res.status(201).json({
        cid: entry.cid,
        size: entry.size,
        contentType: entry.contentType,
        uri: `ipfs://${entry.cid}`,
      });
    } catch (error) {
      next(error);
    }
  });

  // -------------------------------------------------------------------------
  // GET /api/ipfs-dev/:cid
  // -------------------------------------------------------------------------
  app.get('/api/ipfs-dev/:cid', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const found = await ctx.ipfs.get(req.params.cid);
      if (!found) {
        res.status(404).json({ error: 'NotFound', message: `no blob stored under ${req.params.cid}` });
        return;
      }

      res.setHeader('Content-Type', found.entry.contentType);
      res.setHeader('Content-Length', String(found.bytes.byteLength));
      // Content addressing means the body can never change for a given CID.
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      res.setHeader('X-Ipfs-Dev-Cid', found.entry.cid);
      // Stored XSS hardening: a "JSON" blob can still be sniffed as HTML when a
      // browser is pointed straight at this URL, and the payload is user
      // supplied. `nosniff` forbids content-type guessing; the CSP makes the
      // response inert even if it is treated as a document (no scripts, no
      // same-origin access, sandboxed).
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      res.end(Buffer.from(found.bytes));
    } catch (error) {
      next(error);
    }
  });

  // -------------------------------------------------------------------------
  // Fallbacks
  // -------------------------------------------------------------------------
  app.use((_req: Request, res: Response) => {
    res.status(404).json({ error: 'NotFound', message: 'unknown endpoint' });
  });

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof IpfsDevTooLargeError) {
      res.status(413).json({ error: 'PayloadTooLarge', message: error.message });
      return;
    }
    if (error instanceof IpfsDevInvalidCidError) {
      res.status(400).json({ error: 'InvalidCid', message: error.message });
      return;
    }

    const maybeBodyError = error as { type?: string; status?: number };
    if (maybeBodyError?.type === 'entity.too.large') {
      res.status(413).json({
        error: 'PayloadTooLarge',
        message: `request body exceeds the ${ctx.config.bodyLimit} limit`,
      });
      return;
    }

    const message = error instanceof Error ? error.message : 'unexpected failure';
    // eslint-disable-next-line no-console -- a relayer operator needs the trace.
    console.error('[relayer] unhandled error:', error);
    res.status(500).json({ error: 'InternalError', message });
  });

  return app;
}

/** Re-exported so `index.ts` can log a consistent banner. */
export type { Provider, Signer };
