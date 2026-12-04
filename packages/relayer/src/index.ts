/**
 * @shadow-bazaar/relayer
 *
 * Stateless, untrusted gasless relay for the two privacy-critical write paths:
 *
 *   POST /api/relay/zk-review        -> ShadowBazaarCore.submitAnonymousReview
 *   POST /api/relay/stealth-withdraw -> StealthEscrowVault.withdrawWithSignature
 *   GET  /api/ipfs-dev/:cid          -> deterministic local IPFS stand-in
 *
 * Every relayed call is pre-flighted with `.staticCall()` before broadcast
 * (AGENTS.md §2.3), so a tampered rating or a replayed signature costs zero gas.
 */

import { createApp, createRelayerContext } from './app';
import { RelayerConfigError, loadConfig } from './config';
import { loadDotEnv } from './env';

export const RELAYER_VERSION = '0.1.0';

async function main(): Promise<void> {
  // Must run before `loadConfig()` reads `process.env`. Loads the monorepo-root
  // `.env` first, then the package-level one, without ever shadowing variables
  // that the operator exported for real.
  const envFiles = loadDotEnv();

  const config = loadConfig();
  const ctx = await createRelayerContext(config);
  const app = createApp(ctx);

  const server = app.listen(config.port, () => {
    // eslint-disable-next-line no-console -- operator-facing startup banner.
    console.log(
      [
        `shadowbazaar relayer v${RELAYER_VERSION}`,
        `  listening   http://0.0.0.0:${config.port}`,
        `  rpc         ${config.rpcUrl} (chainId ${ctx.chainId})`,
        `  relayer     ${ctx.relayerAddress}`,
        `  core        ${config.coreAddress}`,
        `  vault       ${config.vaultAddress}`,
        `  minFee      ${config.minRelayerFee} wei`,
        `  rateLimit   ${config.rateLimit.enabled ? `${config.rateLimit.max}/${config.rateLimit.windowMs}ms` : 'disabled'}`,
        `  env         ${[envFiles.root, envFiles.package].filter(Boolean).join(' + ') || '(process env only)'}`,
      ].join('\n'),
    );
  });

  const shutdown = (signal: string): void => {
    // eslint-disable-next-line no-console -- operator-facing shutdown notice.
    console.log(`\n[relayer] ${signal} received, draining connections…`);
    server.close(() => process.exit(0));
    // Do not hang forever on keep-alive sockets.
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

// Only boot when executed directly; the test suite imports `createApp` instead.
if (require.main === module) {
  main().catch((error: unknown) => {
    if (error instanceof RelayerConfigError) {
      // eslint-disable-next-line no-console -- configuration errors must be loud.
      console.error(`[relayer] configuration error: ${error.message}`);
    } else {
      // eslint-disable-next-line no-console -- startup failures must be loud.
      console.error('[relayer] failed to start:', error);
    }
    process.exit(1);
  });
}
