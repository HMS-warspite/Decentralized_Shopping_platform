// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * @title IShadowBazaar
 * @notice Shared data model for the ShadowBazaar dual-track marketplace.
 *
 * The protocol has ZERO platform commission: no fee recipient, no admin
 * withdrawal path, and no privileged function that can move user funds. Every
 * payout leaves the system through `StealthEscrowVault` (pull-over-push).
 */
interface IShadowBazaar {
    /**
     * Physical goods settle through an escrow handshake (accept -> ship ->
     * confirm), digital goods settle optimistically through FairSwap
     * (accept -> reveal key -> challenge window -> finalize).
     */
    enum ProductType {
        Physical,
        Digital
    }

    /**
     * Order lifecycle. `Paid` and `Accepted` are shared by both tracks; the
     * remaining states are track-specific but kept in one enum so a single
     * storage slot describes the whole machine.
     */
    enum OrderStatus {
        Paid, // buyer funded the order, waiting for the seller to accept
        Accepted, // seller locked the dynamic collateral d_S(R)
        Shipped, // [physical] seller submitted an encrypted shipping proof
        KeyRevealed, // [digital] seller revealed k, FairSwap challenge window open
        Completed, // settled to the stealth address, commitment inserted into the tree
        Refunded, // timed-out / cancelled, buyer made whole
        Slashed, // mutual assured destruction or seller timeout
        FraudSlashed // [digital] FairSwap fraud proven mathematically
    }

    /**
     * Public identity material a user registers once. Nothing here reveals a
     * wallet balance or a purchase history.
     */
    struct UserIdentity {
        bytes32 encryptionPubKey; // X25519 public key (E2EE shipping addresses)
        bytes spendingPubKey; // EIP-5564 33-byte compressed secp256k1
        bytes viewingPubKey; // EIP-5564 33-byte compressed secp256k1
        bool registered;
    }

    /**
     * FairSwap commitment for a digital product.
     *
     * `plainRoot` and `encRoot` are computed off-chain by
     * `shared-crypto/src/fairswap.ts`; `bmtDepth` is log2(leafCount) and is
     * validated to [1, 16] so the on-chain fraud-proof loop stays bounded.
     */
    struct DigitalMeta {
        bytes32 plainRoot; // V[1] of the 1-indexed plaintext heap
        bytes32 encRoot; // root of the ciphertext Merkle tree over E[0..2N-1]
        bytes32 keyHash; // keccak256(k), verified on reveal
        uint8 bmtDepth; // log2(leafCount), 1..16
        string encryptedFileCID; // IPFS CID of the encrypted BMT bundle
    }

    struct Product {
        uint256 id;
        address seller;
        ProductType productType;
        uint256 price; // wei
        uint256 stock;
        string metadataCID; // public product JSON (image, description, fileLength...)
        bool isActive;
        DigitalMeta digitalMeta; // only meaningful when productType == Digital
    }

    struct Order {
        uint256 orderId;
        uint256 productId;
        address buyer;
        address seller;
        ProductType productType;
        uint256 price;
        uint256 buyerDeposit; // physical only: 0.25 * price
        uint256 sellerCollateral; // d_S(R) locked on accept
        address stealthAddress; // EIP-5564 one-time payout address
        bytes ephemeralPubKey; // R = r*G, announced with the payout
        uint8 viewTag; // first byte of keccak256(compressed(r*P_view))
        bytes32 reviewCommitment; // Poseidon(secret, nullifier, productId)
        string encryptedShippingCID; // E2EE envelope CID (physical)
        string shippingProofCID; // encrypted logistics proof CID (physical)
        bytes32 revealedKey; // [digital] k revealed by the seller
        uint256 createdAt;
        uint256 stateUpdatedAt;
        OrderStatus status;
    }
}
