pragma circom 2.1.6;

/*
 * ShadowBazaar — anonymous review eligibility circuit (Innovation 2).
 *
 * Statement proved in zero knowledge:
 *
 *   "I know (secret, nullifier, path) such that
 *      Poseidon(secret, nullifier, productId) is a leaf of the tree with root
 *      `root`, AND nullifierHash == Poseidon(nullifier, productId), AND the
 *      rating I am publishing is in [1, 5]."
 *
 * The buyer proves this WITHOUT revealing which leaf is theirs, i.e. without
 * linking the review to their wallet. Uniqueness is enforced by `nullifierHash`,
 * which the contract stores in a spent-set.
 *
 * ---------------------------------------------------------------------------
 * PUBLIC SIGNAL ORDER — DO NOT REORDER
 * ---------------------------------------------------------------------------
 * [0] root            on-chain Poseidon root the commitment was inserted into
 * [1] nullifierHash   Poseidon(nullifier, productId); replay protection
 * [2] productId       product being reviewed (bound into both hashes)
 * [3] rating          1..5, consumed by ReputationEngine
 * [4] reviewCidHash   keccak256(IPFS CID) mod p, binds the review text
 *
 * `packages/shared-crypto` hardcodes this order in REVIEW_PUBLIC_SIGNAL_ORDER
 * and the Solidity verifier wrapper must pass arguments in the same order.
 * ---------------------------------------------------------------------------
 */

include "circomlib/circuits/poseidon.circom";
include "circomlib/circuits/comparators.circom";
include "./MerkleTreeChecker.circom";

template AnonymousReview(levels) {
    // ===== Public inputs (the Groth16 statement) =====
    signal input root;
    signal input nullifierHash;
    signal input productId;
    signal input rating;
    signal input reviewCidHash;

    // ===== Private witness (never leaves the browser) =====
    signal input secret;
    signal input nullifier;
    signal input pathElements[levels];
    signal input pathIndices[levels];

    /*
     * ---------------------------------------------------------------------
     * 1. Range check: 1 <= rating <= 5
     * ---------------------------------------------------------------------
     * GreaterEqThan(8) / LessEqThan(8) internally instantiate Num2Bits(8),
     * which CONSTRAINS both operands to be < 2^8. That is what makes the range
     * proof sound: a prover cannot pass `rating = p - 1` and have it wrap
     * around, because the comparator would first fail to decompose it into 8
     * bits. The two comparisons then pin the value to exactly {1,2,3,4,5}.
     */
    component gteOne = GreaterEqThan(8);
    gteOne.in[0] <== rating;
    gteOne.in[1] <== 1;
    gteOne.out === 1;

    component lteFive = LessEqThan(8);
    lteFive.in[0] <== rating;
    lteFive.in[1] <== 5;
    lteFive.out === 1;

    /*
     * ---------------------------------------------------------------------
     * 2. Rebuild the leaf commitment: Poseidon(secret, nullifier, productId)
     * ---------------------------------------------------------------------
     * This must match exactly what the buyer computed at checkout and what
     * ShadowBazaarCore inserted into IncrementalPoseidonTree on completion.
     */
    component commitmentHasher = Poseidon(3);
    commitmentHasher.inputs[0] <== secret;
    commitmentHasher.inputs[1] <== nullifier;
    commitmentHasher.inputs[2] <== productId;

    /*
     * ---------------------------------------------------------------------
     * 3. Nullifier hash: Poseidon(nullifier, productId) == nullifierHash
     * ---------------------------------------------------------------------
     * Binding `productId` here means one purchase yields one review per
     * product, and the same nullifier cannot be replayed on another product.
     */
    component nullifierHasher = Poseidon(2);
    nullifierHasher.inputs[0] <== nullifier;
    nullifierHasher.inputs[1] <== productId;
    nullifierHasher.out === nullifierHash;

    /*
     * ---------------------------------------------------------------------
     * 4. Merkle inclusion: recompute the root and compare with the public one
     * ---------------------------------------------------------------------
     * `tree.root === root` is the constraint that turns the whole path into a
     * statement about the on-chain tree. If any sibling, any path index, or the
     * leaf itself is wrong, the recomputed root differs and the proof fails.
     */
    component tree = MerkleTreeInclusionProof(levels);
    tree.leaf <== commitmentHasher.out;
    for (var i = 0; i < levels; i++) {
        tree.pathElements[i] <== pathElements[i];
        tree.pathIndices[i] <== pathIndices[i];
    }
    tree.root === root;

    /*
     * ---------------------------------------------------------------------
     * 5. Anti-relayer-tampering binding (quadratic constraints)
     * ---------------------------------------------------------------------
     * Why this block exists:
     *   `rating` and `reviewCidHash` are PUBLIC inputs supplied by whoever
     *   submits the transaction. In our design that is an untrusted relayer.
     *   A public signal that appears in NO constraint gets a column of zeros in
     *   the R1CS, so its contribution to the verifier's input commitment (IC)
     *   is the identity point — meaning a relayer could change it freely and
     *   the proof would still verify.
     *
     *   `rating` is already tied down by the comparators above, but
     *   `reviewCidHash` would otherwise appear nowhere. The two rank-1
     *   constraints below (`x * x = xSq`) place both signals in the A and B
     *   matrices of a non-linear constraint, which forces them into the QAP and
     *   therefore into the verifier's IC. Any 1-bit change to either value now
     *   makes `verifyProof` return false.
     *
     *   test/AnonymousReview.test.ts asserts this property directly by mutating
     *   both signals in `publicSignals` after an honest proof is generated.
     */
    signal ratingSq <== rating * rating;
    signal reviewCidHashSq <== reviewCidHash * reviewCidHash;
    signal bindingCheck <== ratingSq + reviewCidHashSq;

    // `bindingCheck` is intentionally not exposed; its only job is to keep the
    // two quadratic constraints alive through the optimizer.
    bindingCheck === bindingCheck;
}

/*
 * Depth 16 => 65,536 review commitments, matching
 * IncrementalPoseidonTree.DEPTH and shared-crypto TREE_DEPTH.
 *
 * The `public` list also fixes the public signal order used by snarkjs
 * (`publicSignals`) and by the on-chain verifier call.
 */
component main { public [root, nullifierHash, productId, rating, reviewCidHash] } = AnonymousReview(16);
