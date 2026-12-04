pragma circom 2.1.6;

/*
 * ShadowBazaar — Poseidon Merkle inclusion sub-circuit.
 *
 * This template recomputes the root of a depth-`levels` Poseidon Merkle tree
 * from a leaf and its authentication path. It is shared by `AnonymousReview`
 * and is the ONLY place where the tree hashing convention is expressed, so the
 * on-chain `IncrementalPoseidonTree` and the off-chain `PoseidonMerkleTree`
 * (packages/shared-crypto/src/poseidonTree.ts) must agree with this file.
 *
 * Layout convention (identical to the Solidity implementation):
 *   - level 0 holds the leaves,
 *   - a parent is Poseidon(left, right) using circomlib's BN254 Poseidon(2),
 *   - an empty subtree hashes to the "zero value" chain
 *     zeros[0] = keccak256("shadowbazaar") mod p, zeros[i] = Poseidon(zeros[i-1], zeros[i-1]).
 *     Those zeros are *not* used here: they are baked into the tree that the
 *     prover queries, and the proof carries them as ordinary path elements.
 *
 * Import style note: the include path is library-relative ("circomlib/..."),
 * NOT a hardcoded "../node_modules/...". The compiler is given the search path
 * on the command line (`circom -l node_modules ...`), which keeps this file
 * independent of the package manager's node_modules layout.
 */

include "circomlib/circuits/poseidon.circom";
include "circomlib/circuits/mux1.circom";

/*
 * Recomputes the Merkle root for a leaf at an arbitrary position.
 *
 * Inputs:
 *   leaf                  — the committed leaf value (Poseidon(secret, nullifier, productId))
 *   pathElements[levels]  — sibling hash at each level, leaf level first
 *   pathIndices[levels]   — 0 if the current node is the LEFT child, 1 if RIGHT
 *
 * Output:
 *   root                  — the recomputed root; the caller compares it to the
 *                           public `root` signal, which binds the whole path.
 *
 * Security notes:
 *   - `pathIndices[i] * (1 - pathIndices[i]) === 0` is mandatory. Without it a
 *     malicious prover could supply e.g. 2 and the Mux would silently select a
 *     third, undefined ordering, breaking the "left/right" semantics that the
 *     on-chain tree relies on.
 *   - `MultiMux1(2)` is used instead of a `signal ? a : b` construct because
 *     circom has no ternary operator on signals; the mux encodes the selection
 *     as a linear constraint, which keeps the circuit cheap (no extra bits).
 */
template MerkleTreeInclusionProof(levels) {
    signal input leaf;
    signal input pathElements[levels];
    signal input pathIndices[levels];
    signal output root;

    component hashers[levels];
    component mux[levels];

    // hashes[i] is the node value at level i of the path (hashes[0] == leaf).
    signal hashes[levels + 1];
    hashes[0] <== leaf;

    for (var i = 0; i < levels; i++) {
        // Enforce a real boolean selector: pathIndices[i] ∈ {0, 1}.
        pathIndices[i] * (1 - pathIndices[i]) === 0;

        /*
         * Ordering mux. With s = pathIndices[i]:
         *   s = 0 (current node is a left child)  -> (out[0], out[1]) = (hashes[i], sibling)
         *   s = 1 (current node is a right child) -> (out[0], out[1]) = (sibling, hashes[i])
         * The two rows of `c` are exact mirror images, so out[0]/out[1] always
         * end up as (left, right) in the canonical order used by Poseidon(left, right).
         */
        mux[i] = MultiMux1(2);
        mux[i].c[0][0] <== hashes[i];
        mux[i].c[0][1] <== pathElements[i];
        mux[i].c[1][0] <== pathElements[i];
        mux[i].c[1][1] <== hashes[i];
        mux[i].s <== pathIndices[i];

        hashers[i] = Poseidon(2);
        hashers[i].inputs[0] <== mux[i].out[0];
        hashers[i].inputs[1] <== mux[i].out[1];

        // Advance one level up the tree.
        hashes[i + 1] <== hashers[i].out;
    }

    root <== hashes[levels];
}
