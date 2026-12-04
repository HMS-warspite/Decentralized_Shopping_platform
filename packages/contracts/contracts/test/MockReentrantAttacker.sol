// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {StealthEscrowVault} from "../StealthEscrowVault.sol";

interface ICoreForAttacker {
    function createPhysicalOrder(
        uint256 productId,
        address stealthAddress,
        bytes calldata ephemeralPubKey,
        uint8 viewTag,
        bytes32 reviewCommitment,
        string calldata encryptedShippingCID
    ) external payable returns (uint256 orderId);

    function cancelUnaccepted(uint256 orderId) external;

    function confirmDelivery(uint256 orderId) external;
}

/**
 * @title MockReentrantAttacker
 * @notice Test-only contract that re-enters the vault from its `receive` hook.
 *
 * It can act as a normal buyer (so it accumulates a real pending balance) and
 * as a stealth recipient (so it accumulates a real stealth balance). On the
 * first incoming ETH transfer it attempts a second withdrawal; the inner call
 * is wrapped in try/catch so the outer transfer still succeeds and the test can
 * assert the economic outcome — the balance is paid out exactly once.
 *
 * Two different balances are used on purpose: re-entering `withdrawPending`
 * while receiving a stealth payout cannot be stopped by the CEI zeroing of the
 * *stealth* balance, so it isolates the `ReentrancyGuard` itself.
 */
contract MockReentrantAttacker {
    StealthEscrowVault public immutable vault;
    ICoreForAttacker public immutable core;
    bytes public ephemeralPubKey;

    uint256 public orderId;
    bool private _attacking;

    bool public reentryAttempted;
    bool public reentryBlocked;

    constructor(address core_, address vault_, bytes memory ephemeralPubKey_) {
        core = ICoreForAttacker(core_);
        vault = StealthEscrowVault(vault_);
        ephemeralPubKey = ephemeralPubKey_;
    }

    /// @notice Place an order with this contract as buyer AND stealth recipient.
    function placeOrder(uint256 productId, bytes32 commitment) external payable {
        orderId = core.createPhysicalOrder{value: msg.value}(
            productId,
            address(this),
            ephemeralPubKey,
            0,
            commitment,
            'ipfs://reentrant'
        );
    }

    function confirmOrder(uint256 id) external {
        core.confirmDelivery(id);
    }

    function cancelOrder(uint256 id) external {
        core.cancelUnaccepted(id);
    }

    function withdrawStealth() external {
        vault.withdraw();
    }

    function withdrawPending() external {
        vault.withdrawPending();
    }

    receive() external payable {
        if (_attacking) return;
        _attacking = true;
        reentryAttempted = true;

        // Target a DIFFERENT bucket than the one currently being paid out.
        try vault.withdrawPending() {
            reentryBlocked = false;
        } catch {
            reentryBlocked = true;
        }
    }
}
