// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * @title IVerifier
 * @notice Minimal interface over the snarkjs-generated `Groth16Verifier`.
 *
 * The generated contract exposes
 *   `verifyProof(uint[2], uint[2][2], uint[2], uint[5]) public view returns (bool)`
 * which is ABI-identical to the signature below (`uint` == `uint256`).
 *
 * The five public signals are, in this exact order:
 *   [0] root           Poseidon root the review commitment was inserted into
 *   [1] nullifierHash  Poseidon(nullifier, productId)
 *   [2] productId
 *   [3] rating         1..5
 *   [4] reviewCidHash  keccak256(reviewCid) mod SNARK_SCALAR_FIELD
 *
 * Reordering these would make every proof verify as false — the order is part
 * of the circuit's `component main { public [...] }` declaration.
 */
interface IVerifier {
    function verifyProof(
        uint256[2] calldata a,
        uint256[2][2] calldata b,
        uint256[2] calldata c,
        uint256[5] calldata publicSignals
    ) external view returns (bool);
}
