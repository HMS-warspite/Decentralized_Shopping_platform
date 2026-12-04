// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface ICoreForReverter {
    function createPhysicalOrder(
        uint256 productId,
        address stealthAddress,
        bytes calldata ephemeralPubKey,
        uint8 viewTag,
        bytes32 reviewCommitment,
        string calldata encryptedShippingCID
    ) external payable returns (uint256 orderId);

    function confirmDelivery(uint256 orderId) external;
}

interface IVaultForReverter {
    function withdrawPending() external;
}

/**
 * @title MockRevertOnReceive
 * @notice Test-only contract that rejects every incoming ETH transfer.
 *
 * This is the classic "griefing recipient": if the protocol pushed ETH to users
 * as a side effect of settlement, one such contract would permanently brick the
 * order. Because ShadowBazaar is pull-over-push, settlement only *credits* this
 * contract, so every state transition must still succeed. Only its own
 * `withdrawPending()` call is expected to fail.
 */
contract MockRevertOnReceive {
    ICoreForReverter public immutable core;
    IVaultForReverter public immutable vault;
    bytes public ephemeralPubKey;

    uint256 public orderId;

    constructor(address core_, address vault_, bytes memory ephemeralPubKey_) {
        core = ICoreForReverter(core_);
        vault = IVaultForReverter(vault_);
        ephemeralPubKey = ephemeralPubKey_;
    }

    function placeOrder(uint256 productId, bytes32 commitment) external payable {
        orderId = core.createPhysicalOrder{value: msg.value}(
            productId,
            address(this),
            ephemeralPubKey,
            0,
            commitment,
            'ipfs://reverting'
        );
    }

    function confirm() external {
        core.confirmDelivery(orderId);
    }

    function withdrawPending() external {
        vault.withdrawPending();
    }

    receive() external payable {
        revert('MockRevertOnReceive: no ETH accepted');
    }
}
