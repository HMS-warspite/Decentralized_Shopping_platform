/**
 * @shadow-bazaar/circuits
 *
 * Circom 2.1 sources and build artifacts for `AnonymousReview.circom`.
 *
 * Implemented in Phase 2:
 *   - src/AnonymousReview.circom   (Depth 16, public signal order
 *                                   [root, nullifierHash, productId, rating, reviewCidHash])
 *   - src/MerkleTreeChecker.circom
 *   - scripts/compile_and_setup.sh (compile -> Powers of Tau -> Groth16 zkey -> Groth16Verifier.sol)
 *   - artifacts/AnonymousReview.wasm | _final.zkey | verification_key.json
 */

import { resolve } from 'node:path';

/** Must match `TREE_DEPTH` in @shadow-bazaar/shared-crypto and IncrementalPoseidonTree.sol. */
export const CIRCUIT_TREE_DEPTH = 16;

/** Circuit name as emitted by the compiler (drives every artifact filename). */
export const CIRCUIT_NAME = 'AnonymousReview';

/** Local prebuilt circom 2.1.x binary (git-ignored, provisioned by Phase 0 toolchain setup). */
export const CIRCOM_BINARY = resolve(__dirname, '..', 'bin', 'circom.exe');

/** Directory receiving .wasm / .zkey / verification_key.json. */
export const ARTIFACTS_DIR = resolve(__dirname, '..', 'artifacts');
