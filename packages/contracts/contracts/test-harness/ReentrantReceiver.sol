// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {StealthEscrowVault} from "../StealthEscrowVault.sol";

interface ICoreOrders {
    function createPhysicalOrder(
        uint256 productId,
        address stealthAddress,
        bytes calldata ephemeralPubKey,
        uint8 viewTag,
        bytes32 reviewCommitment,
        string calldata encryptedShippingCID
    ) external payable returns (uint256 orderId);

    function cancelUnaccepted(uint256 orderId) external;
}

/**
 * @title ReentrantReceiver
 * @notice Test-only attacker that re-enters the vault from its `receive` hook.
 *
 * It behaves like a legitimate buyer (places an order, waits out the accept
 * timeout, cancels) so the vault credits it a real pending balance, then tries
 * to withdraw a second time from inside the ETH transfer callback.
 *
 * The inner call is wrapped in try/catch on purpose: if the attacker let the
 * revert bubble up, the outer transfer would fail and the test could not tell
 * "reentrancy blocked" apart from "attacker is broken". Catching it lets the
 * test assert the economic outcome instead — the balance is withdrawn exactly
 * once.
 */
contract ReentrantReceiver {
    StealthEscrowVault public immutable vault;
    ICoreOrders public immutable core;
    bytes public ephemeralPubKey;

    uint256 public orderId;
    bool private _attacking;

    bool public reentryAttempted;
    bool public reentryBlocked;

    constructor(address core_, address vault_, bytes memory ephemeralPubKey_) {
        core = ICoreOrders(core_);
        vault = StealthEscrowVault(vault_);
        ephemeralPubKey = ephemeralPubKey_;
    }

    /// @notice Create a physical order with this contract as the buyer.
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

    /// @notice Cancel after the accept timeout, which credits this contract.
    function cancel() external {
        core.cancelUnaccepted(orderId);
    }

    /// @notice Start the withdrawal that triggers the callback.
    function withdraw() external {
        vault.withdrawPending();
    }

    receive() external payable {
        if (_attacking) return;
        _attacking = true;
        reentryAttempted = true;

        try vault.withdrawPending() {
            reentryBlocked = false;
        } catch {
            reentryBlocked = true;
        }
    }
}
