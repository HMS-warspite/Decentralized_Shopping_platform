// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

import {IShadowBazaar} from "./interfaces/IShadowBazaar.sol";

/**
 * @title StealthEscrowVault
 * @notice Custody + EIP-5564 announcements + gasless stealth withdrawals.
 *
 * The vault is the ONLY place ETH leaves the protocol. Everything is
 * pull-over-push: the core credits a balance here, and the beneficiary (or a
 * relayer acting on a signed authorization) pulls it out. No function pushes
 * ETH to a user as a side effect of another action, so a reverting recipient
 * can never brick an order.
 *
 * Gas paradox and its solution
 * ----------------------------
 * A stealth address holds funds but no ETH. Funding it from the seller's main
 * wallet would create the exact on-chain link the protocol exists to hide.
 * `withdrawWithSignature` therefore lets the holder of the stealth private key
 * sign an EIP-712 authorisation offline; any relayer can submit it and is paid
 * `relayerFee` out of the withdrawal for the gas. The stealth address never
 * needs a balance, and the relayer learns nothing beyond the fee.
 *
 * EIP-712 domain is pinned to
 *   name    = "ShadowBazaar Stealth Escrow"
 *   version = "1"
 * and the struct field order is byte-identical to
 * `STEALTH_WITHDRAWAL_TYPES` in `shared-crypto/src/stealth.ts`. A mismatch in
 * either silently invalidates every withdrawal signature.
 */
contract StealthEscrowVault is EIP712, ReentrancyGuard {
    /// @dev Must match STEALTH_WITHDRAWAL_TYPES exactly (name and order).
    bytes32 private constant STEALTH_WITHDRAWAL_TYPEHASH = keccak256(
        "StealthWithdrawal(address stealthAddress,address recipient,uint256 amount,uint256 relayerFee,uint256 nonce,uint256 deadline)"
    );

    /// @dev EIP-5564 scheme id used by this protocol.
    uint256 private constant SECP256K1_SCHEME_ID = 1;

    error NotCore();
    error AlreadyRegistered();
    error NotRegistered();
    error InvalidPublicKeyLength();
    error ZeroAddress();
    error ZeroAmount();
    error NothingToWithdraw();
    error InsufficientBalance();
    error FeeExceedsAmount();
    error InvalidNonce();
    error SignatureExpired();
    error InvalidSignature();
    error EthTransferFailed();

    /// @notice The only address allowed to credit balances.
    address public immutable core;

    /// @dev Registered identity material (private: dynamic bytes members).
    mapping(address => IShadowBazaar.UserIdentity) private _identities;

    /// @notice Funds owed to a one-time stealth address.
    mapping(address => uint256) public stealthBalances;

    /// @notice Funds owed to a regular address (refunds, bounties, deposits).
    mapping(address => uint256) public pendingWithdrawals;

    /// @notice Next accepted EIP-712 nonce per stealth address (replay guard).
    mapping(address => uint256) public withdrawalNonces;

    /// @notice EIP-5564 announcement emitted whenever a stealth address is funded.
    event Announcement(
        uint256 indexed schemeId,
        address indexed stealthAddress,
        address indexed caller,
        bytes ephemeralPubKey,
        bytes metadata
    );

    event IdentityRegistered(
        address indexed user,
        bytes32 encryptionPubKey,
        bytes spendingPubKey,
        bytes viewingPubKey
    );
    event StealthCredited(address indexed stealthAddress, uint256 amount);
    event PendingCredited(address indexed user, uint256 amount);
    event StealthWithdrawn(
        address indexed stealthAddress,
        address indexed recipient,
        uint256 amount,
        uint256 relayerFee
    );
    event PendingWithdrawn(address indexed user, uint256 amount);

    modifier onlyCore() {
        if (msg.sender != core) revert NotCore();
        _;
    }

    constructor(address core_) EIP712("ShadowBazaar Stealth Escrow", "1") {
        if (core_ == address(0)) revert ZeroAddress();
        core = core_;
    }

    // ---------------------------------------------------------------------
    // Identity registry
    // ---------------------------------------------------------------------

    /**
     * @notice Register the three public keys a user needs to trade privately.
     * @param encryptionPubKey X25519 public key (32 bytes) for E2EE envelopes.
     * @param spendingPubKey EIP-5564 compressed secp256k1 spending key (33 bytes).
     * @param viewingPubKey EIP-5564 compressed secp256k1 viewing key (33 bytes).
     */
    function registerIdentity(
        bytes32 encryptionPubKey,
        bytes calldata spendingPubKey,
        bytes calldata viewingPubKey
    ) external {
        if (_identities[msg.sender].registered) revert AlreadyRegistered();
        if (spendingPubKey.length != 33 || viewingPubKey.length != 33) {
            revert InvalidPublicKeyLength();
        }

        _identities[msg.sender] = IShadowBazaar.UserIdentity({
            encryptionPubKey: encryptionPubKey,
            spendingPubKey: spendingPubKey,
            viewingPubKey: viewingPubKey,
            registered: true
        });

        emit IdentityRegistered(msg.sender, encryptionPubKey, spendingPubKey, viewingPubKey);
    }

    /// @notice Read a registered identity.
    function getIdentity(address user) external view returns (IShadowBazaar.UserIdentity memory) {
        return _identities[user];
    }

    /// @notice Whether `user` has registered their public keys.
    function isRegistered(address user) external view returns (bool) {
        return _identities[user].registered;
    }

    // ---------------------------------------------------------------------
    // Crediting (core only, value attached)
    // ---------------------------------------------------------------------

    /**
     * @notice Fund a one-time stealth address and broadcast its announcement.
     * @dev Called by the core when an order settles. Emits the EIP-5564
     *      `Announcement` so the seller's scanner can find the payment with the
     *      view tag alone.
     */
    function creditStealth(
        address stealthAddress,
        bytes calldata ephemeralPubKey,
        uint8 viewTag
    ) external payable onlyCore {
        if (stealthAddress == address(0)) revert ZeroAddress();
        if (msg.value == 0) revert ZeroAmount();

        stealthBalances[stealthAddress] += msg.value;

        emit Announcement(
            SECP256K1_SCHEME_ID,
            stealthAddress,
            msg.sender,
            ephemeralPubKey,
            abi.encodePacked(viewTag)
        );
        emit StealthCredited(stealthAddress, msg.value);
    }

    /**
     * @notice Credit a regular address (buyer deposit refunds, slashing bounties).
     */
    function creditPending(address user) external payable onlyCore {
        if (user == address(0)) revert ZeroAddress();
        if (msg.value == 0) revert ZeroAmount();

        pendingWithdrawals[user] += msg.value;
        emit PendingCredited(user, msg.value);
    }

    // ---------------------------------------------------------------------
    // Pull withdrawals
    // ---------------------------------------------------------------------

    /**
     * @notice Withdraw a stealth balance directly (requires the caller to hold
     *         the stealth key AND some ETH for gas — the fallback path).
     */
    function withdraw() external nonReentrant {
        uint256 amount = stealthBalances[msg.sender];
        if (amount == 0) revert NothingToWithdraw();

        // Effects before interactions.
        stealthBalances[msg.sender] = 0;

        _send(msg.sender, amount);
        emit StealthWithdrawn(msg.sender, msg.sender, amount, 0);
    }

    /// @notice Withdraw a pending (non-stealth) balance.
    function withdrawPending() external nonReentrant {
        uint256 amount = pendingWithdrawals[msg.sender];
        if (amount == 0) revert NothingToWithdraw();

        pendingWithdrawals[msg.sender] = 0;

        _send(msg.sender, amount);
        emit PendingWithdrawn(msg.sender, amount);
    }

    /**
     * @notice Gasless withdrawal authorised by an EIP-712 signature from the
     *         stealth key. The stealth address never needs ETH.
     * @param w Signed withdrawal payload.
     * @param signature 65-byte ECDSA signature over the EIP-712 digest.
     */
    function withdrawWithSignature(
        StealthWithdrawal calldata w,
        bytes calldata signature
    ) external nonReentrant {
        if (w.stealthAddress == address(0) || w.recipient == address(0)) revert ZeroAddress();
        if (block.timestamp > w.deadline) revert SignatureExpired();
        if (w.nonce != withdrawalNonces[w.stealthAddress]) revert InvalidNonce();
        if (w.amount == 0) revert ZeroAmount();
        if (w.relayerFee > w.amount) revert FeeExceedsAmount();

        uint256 balance = stealthBalances[w.stealthAddress];
        if (w.amount > balance) revert InsufficientBalance();

        bytes32 digest = _hashTypedDataV4(
            keccak256(
                abi.encode(
                    STEALTH_WITHDRAWAL_TYPEHASH,
                    w.stealthAddress,
                    w.recipient,
                    w.amount,
                    w.relayerFee,
                    w.nonce,
                    w.deadline
                )
            )
        );

        if (ECDSA.recover(digest, signature) != w.stealthAddress) revert InvalidSignature();

        // Effects.
        withdrawalNonces[w.stealthAddress] = w.nonce + 1;
        stealthBalances[w.stealthAddress] = balance - w.amount;

        // Interactions.
        if (w.relayerFee > 0) {
            _send(msg.sender, w.relayerFee);
        }
        _send(w.recipient, w.amount - w.relayerFee);

        emit StealthWithdrawn(w.stealthAddress, w.recipient, w.amount, w.relayerFee);
    }

    /**
     * @notice EIP-712 payload used by `withdrawWithSignature`.
     * @dev Declared here (not only in the interface) so the ABI exposes it for
     *      the relayer's `staticCall` pre-flight.
     */
    struct StealthWithdrawal {
        address stealthAddress;
        address recipient;
        uint256 amount;
        uint256 relayerFee;
        uint256 nonce;
        uint256 deadline;
    }

    /// @notice EIP-712 digest for a payload — handy for the crypto inspector.
    function hashStealthWithdrawal(
        StealthWithdrawal calldata w
    ) external view returns (bytes32) {
        return
            _hashTypedDataV4(
                keccak256(
                    abi.encode(
                        STEALTH_WITHDRAWAL_TYPEHASH,
                        w.stealthAddress,
                        w.recipient,
                        w.amount,
                        w.relayerFee,
                        w.nonce,
                        w.deadline
                    )
                )
            );
    }

    /// @dev Minimal ETH transfer with an explicit failure mode.
    function _send(address to, uint256 amount) private {
        if (amount == 0) return;
        (bool ok, ) = payable(to).call{value: amount}("");
        if (!ok) revert EthTransferFailed();
    }
}
