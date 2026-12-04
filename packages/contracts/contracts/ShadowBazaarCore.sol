// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

import {IShadowBazaar} from "./interfaces/IShadowBazaar.sol";
import {IVerifier} from "./interfaces/IVerifier.sol";
import {IPoseidonTree} from "./interfaces/IPoseidonTree.sol";
import {ReputationEngine} from "./ReputationEngine.sol";
import {StealthEscrowVault} from "./StealthEscrowVault.sol";
import {FairSwapVerifier} from "./FairSwapVerifier.sol";

/**
 * @title ShadowBazaarCore
 * @notice Dual-track privacy marketplace: physical escrow and FairSwap digital
 *         delivery, both settling into one-time stealth addresses.
 *
 * Design invariants
 * -----------------
 * 1. ZERO COMMISSION. There is no fee recipient, no owner, no `withdrawAll`.
 *    Every wei either returns to the buyer, pays the seller, or is burned by
 *    the mutual-assured-destruction path. The only fee in the system is the
 *    relayer's gas reimbursement, paid by the withdrawing user to whoever
 *    submitted their transaction.
 * 2. PULL OVER PUSH. This contract never transfers ETH to a user. It credits
 *    `StealthEscrowVault`, and beneficiaries withdraw. A malicious recipient
 *    therefore cannot grief an order by reverting on receive.
 * 3. CEI + ReentrancyGuard. Order state is finalised before any external call.
 * 4. Collateral is dynamic. `d_S(R) = P * max(20%, 1 - 0.15*ln(1+R))`, so a new
 *    seller posts 100% and a trusted one posts 20%.
 *
 * Track summary
 * -------------
 *   Physical : Paid -> Accepted (collateral) -> Shipped -> Completed
 *              with cancelUnshipped / cancelUnaccepted / claimDeliveryTimeout /
 *              triggerMutuallyAssuredSlash escape hatches.
 *   Digital  : Paid -> Accepted (collateral) -> KeyRevealed (challenge window)
 *              -> Completed, or FraudSlashed via a FairSwap fraud proof.
 */
contract ShadowBazaarCore is IShadowBazaar, ReentrancyGuard {
    // ---------------------------------------------------------------------
    // Constants
    // ---------------------------------------------------------------------

    /// @notice Buyer honesty deposit on the physical track: 25% of price.
    uint256 public constant BUYER_DEPOSIT_BPS = 2_500;
    uint256 public constant BPS_DENOMINATOR = 10_000;

    /// @notice Seller must accept within this window or the buyer is refunded.
    uint256 public constant ACCEPT_TIMEOUT = 1 days;
    /// @notice Physical: seller must ship within this window after accepting.
    uint256 public constant SHIP_TIMEOUT = 3 days;
    /// @notice Physical: buyer must confirm (or anyone may claim) after shipping.
    uint256 public constant DELIVERY_TIMEOUT = 7 days;
    /// @notice Digital: seller must reveal the key within this window.
    uint256 public constant REVEAL_TIMEOUT = 1 days;
    /// @notice Digital: FairSwap challenge window after the key is revealed.
    uint256 public constant CHALLENGE_WINDOW = 10 minutes;

    /// @notice BN254 scalar field modulus (mirrors the circuit).
    uint256 public constant SNARK_SCALAR_FIELD =
        21888242871839275222246405745257275088548364400416034343698204186575808495617;

    /// @dev Destination for funds destroyed by mutual assured destruction.
    ///      Not a fee collector — nobody can spend from this address.
    address public constant BURN_ADDRESS = 0x000000000000000000000000000000000000dEaD;

    // ---------------------------------------------------------------------
    // Immutable wiring
    // ---------------------------------------------------------------------

    IVerifier public immutable verifier;
    IPoseidonTree public immutable tree;
    ReputationEngine public immutable engine;
    StealthEscrowVault public immutable vault;

    // ---------------------------------------------------------------------
    // Storage
    // ---------------------------------------------------------------------

    uint256 public nextProductId = 1;
    uint256 public nextOrderId = 1;

    mapping(uint256 => Product) private _products;
    mapping(uint256 => Order) private _orders;

    /// @notice Nullifiers already consumed by a submitted review (replay guard).
    mapping(bytes32 => bool) public usedNullifiers;

    /// @notice Number of reviews accepted per product.
    mapping(uint256 => uint256) public reviewsByProduct;

    // ---------------------------------------------------------------------
    // Events
    // ---------------------------------------------------------------------

    event ProductListed(uint256 indexed productId, address indexed seller, ProductType productType, uint256 price);
    event ProductStatusChanged(uint256 indexed productId, bool isActive);
    event OrderCreated(uint256 indexed orderId, uint256 indexed productId, address indexed buyer, uint256 price);
    event OrderAccepted(uint256 indexed orderId, uint256 sellerCollateral);
    event OrderShipped(uint256 indexed orderId, string shippingProofCID);
    event OrderCompleted(uint256 indexed orderId, address stealthAddress, uint256 payout);
    event OrderRefunded(uint256 indexed orderId, uint256 amount);
    event OrderSlashed(uint256 indexed orderId, uint256 burned, uint256 refundedToBuyer);
    event OrderFraudSlashed(uint256 indexed orderId, uint256 buyerBounty);
    /// @notice Emitted when the seller publishes the FairSwap decryption key.
    /// @param orderId The order whose key was revealed.
    /// @param key The symmetric key itself, so a frontend can decrypt the file
    ///        straight from the log without an extra eth_call.
    /// @param keyHash keccak256(key), kept so listeners can verify the key
    ///        against the listing commitment without re-deriving it.
    event DigitalKeyRevealed(uint256 indexed orderId, bytes32 key, bytes32 keyHash);
    event AnonymousReviewSubmitted(
        uint256 indexed productId,
        address indexed seller,
        uint256 nullifierHash,
        uint8 rating,
        string reviewCid
    );

    // ---------------------------------------------------------------------
    // Errors
    // ---------------------------------------------------------------------

    error ZeroAddress();
    error ZeroAmount();
    error UnknownProduct();
    error UnknownOrder();
    error ProductInactive();
    error OutOfStock();
    error InvalidProductType();
    error CannotBuyOwnProduct();
    error IncorrectPayment();
    error InsufficientCollateral();
    error ExcessiveCollateral();
    error OnlySeller();
    error OnlyBuyer();
    error InvalidOrderStatus();
    error TimeoutNotReached();
    error ChallengeWindowActive();
    error ChallengeWindowExpired();
    error InvalidBmtDepth();
    error InvalidDigitalStock();
    error InvalidDigitalMeta();
    error InvalidCommitment();
    error InvalidDigitalKey();
    error InvalidEphemeralPubKey();
    error EthTransferFailed();
    error UnknownMerkleRoot();
    error NullifierAlreadyUsed();
    error ReviewCidHashMismatch();
    error InvalidRating();
    error InvalidZKProof();
    error NoFraudDetected();

    // ---------------------------------------------------------------------
    // Construction
    // ---------------------------------------------------------------------

    /**
     * @param verifier_ snarkjs-generated Groth16 verifier.
     * @param tree_ Deployed IncrementalPoseidonTree (needs library linking and
     *        a one-time `setCore` call from the deploy script).
     */
    constructor(address verifier_, address tree_) {
        if (verifier_ == address(0) || tree_ == address(0)) revert ZeroAddress();

        verifier = IVerifier(verifier_);
        tree = IPoseidonTree(tree_);

        // The engine and vault need to know this contract's address at
        // construction time, so they are created here rather than deployed
        // separately and wired through an admin setter. No privileged path
        // exists to re-point them afterwards.
        engine = new ReputationEngine(address(this));
        vault = new StealthEscrowVault(address(this));
    }

    // ---------------------------------------------------------------------
    // Product listing
    // ---------------------------------------------------------------------

    function listPhysicalProduct(
        uint256 price,
        uint256 stock,
        string calldata metadataCID
    ) external returns (uint256 productId) {
        return _listProduct(price, stock, metadataCID, ProductType.Physical, emptyDigitalMeta());
    }

    /**
     * @notice List a digital good protected by FairSwap.
     * @dev A digital listing MUST have `stock == 1`. `revealDigitalKey` publishes
     *      the symmetric key on-chain (it is the only way the buyer can decrypt),
     *      so after the first sale the ciphertext is public for everyone. Selling
     *      the same `(encRoot, keyHash)` pair more than once would therefore hand
     *      the second buyer a free copy — the key is already in the event log.
     *      One listing == one key reveal == one buyer.
     * @param price Price in wei, paid by the buyer.
     * @param stock Must be exactly 1 (see above).
     * @param metadataCID Off-chain metadata pointer.
     * @param digitalMeta FairSwap commitment bundle (roots, key hash, depth, CID).
     */
    function listDigitalProduct(
        uint256 price,
        uint256 stock,
        string calldata metadataCID,
        DigitalMeta calldata digitalMeta
    ) external returns (uint256 productId) {
        if (stock != 1) revert InvalidDigitalStock();
        if (digitalMeta.bmtDepth < 1 || digitalMeta.bmtDepth > 16) revert InvalidBmtDepth();
        if (
            digitalMeta.plainRoot == bytes32(0) ||
            digitalMeta.encRoot == bytes32(0) ||
            digitalMeta.keyHash == bytes32(0) ||
            bytes(digitalMeta.encryptedFileCID).length == 0
        ) revert InvalidDigitalMeta();

        return _listProduct(price, stock, metadataCID, ProductType.Digital, digitalMeta);
    }

    function toggleProductStatus(uint256 productId) external {
        Product storage product = _products[productId];
        if (product.id == 0) revert UnknownProduct();
        if (product.seller != msg.sender) revert OnlySeller();

        product.isActive = !product.isActive;
        emit ProductStatusChanged(productId, product.isActive);
    }

    function _listProduct(
        uint256 price,
        uint256 stock,
        string calldata metadataCID,
        ProductType productType,
        DigitalMeta memory digitalMeta
    ) private returns (uint256 productId) {
        if (price == 0 || stock == 0) revert ZeroAmount();

        productId = nextProductId++;
        Product storage product = _products[productId];

        product.id = productId;
        product.seller = msg.sender;
        product.productType = productType;
        product.price = price;
        product.stock = stock;
        product.metadataCID = metadataCID;
        product.isActive = true;

        if (productType == ProductType.Digital) {
            product.digitalMeta = digitalMeta;
        }

        emit ProductListed(productId, msg.sender, productType, price);
    }

    function emptyDigitalMeta() private pure returns (DigitalMeta memory) {
        return DigitalMeta(bytes32(0), bytes32(0), bytes32(0), 0, "");
    }

    // ---------------------------------------------------------------------
    // Order creation
    // ---------------------------------------------------------------------

    /**
     * @notice Physical order: buyer pays price + 25% honesty deposit.
     * @param stealthAddress One-time payout address derived from the seller's
     *        EIP-5564 meta-address.
     * @param ephemeralPubKey R = r*G, announced so the seller can scan.
     * @param viewTag First byte of keccak256(compressed(r*P_view)).
     * @param reviewCommitment Poseidon(secret, nullifier, productId).
     */
    function createPhysicalOrder(
        uint256 productId,
        address stealthAddress,
        bytes calldata ephemeralPubKey,
        uint8 viewTag,
        bytes32 reviewCommitment,
        string calldata encryptedShippingCID
    ) external payable nonReentrant returns (uint256 orderId) {
        Product storage product = _activeProduct(productId);
        if (product.productType != ProductType.Physical) revert InvalidProductType();
        if (msg.sender == product.seller) revert CannotBuyOwnProduct();
        if (reviewCommitment == bytes32(0)) revert InvalidCommitment();

        uint256 deposit = (product.price * BUYER_DEPOSIT_BPS) / BPS_DENOMINATOR;
        if (msg.value != product.price + deposit) revert IncorrectPayment();

        product.stock -= 1;

        orderId = _createOrder(
            product,
            productId,
            deposit,
            stealthAddress,
            ephemeralPubKey,
            viewTag,
            reviewCommitment
        );

        Order storage order = _orders[orderId];
        order.encryptedShippingCID = encryptedShippingCID;
    }

    /**
     * @notice Digital order: buyer pays price only; the seller locks collateral
     *         on accept, before any key is revealed.
     */
    function createDigitalOrder(
        uint256 productId,
        address stealthAddress,
        bytes calldata ephemeralPubKey,
        uint8 viewTag,
        bytes32 reviewCommitment
    ) external payable nonReentrant returns (uint256 orderId) {
        Product storage product = _activeProduct(productId);
        if (product.productType != ProductType.Digital) revert InvalidProductType();
        if (msg.sender == product.seller) revert CannotBuyOwnProduct();
        if (reviewCommitment == bytes32(0)) revert InvalidCommitment();
        if (msg.value != product.price) revert IncorrectPayment();

        product.stock -= 1;

        orderId = _createOrder(
            product,
            productId,
            0,
            stealthAddress,
            ephemeralPubKey,
            viewTag,
            reviewCommitment
        );
    }

    function _createOrder(
        Product storage product,
        uint256 productId,
        uint256 buyerDeposit,
        address stealthAddress,
        bytes calldata ephemeralPubKey,
        uint8 viewTag,
        bytes32 reviewCommitment
    ) private returns (uint256 orderId) {
        if (stealthAddress == address(0)) revert ZeroAddress();
        if (ephemeralPubKey.length != 33) revert InvalidEphemeralPubKey();
        // The commitment becomes a Poseidon leaf at settlement. A random 32-byte
        // value is >= the BN254 scalar field roughly 75% of the time, so reject
        // it here instead of letting `tree.insert` fail much later, after the
        // buyer has already paid.
        if (uint256(reviewCommitment) >= SNARK_SCALAR_FIELD) revert InvalidCommitment();

        orderId = nextOrderId++;
        Order storage order = _orders[orderId];

        order.orderId = orderId;
        order.productId = productId;
        order.buyer = msg.sender;
        order.seller = product.seller;
        order.productType = product.productType;
        order.price = product.price;
        order.buyerDeposit = buyerDeposit;
        // Snapshot the collateral requirement at ORDER time, not at accept time.
        // Otherwise a seller could complete an unrelated old order, farm a 5-star
        // review, and then accept a pre-existing high-risk order at a much lower
        // collateral ratio (TC-DC-07 front-running).
        order.sellerCollateral = engine.collateralFor(product.seller, product.price);
        order.stealthAddress = stealthAddress;
        order.ephemeralPubKey = ephemeralPubKey;
        order.viewTag = viewTag;
        order.reviewCommitment = reviewCommitment;
        order.createdAt = block.timestamp;
        order.stateUpdatedAt = block.timestamp;
        order.status = OrderStatus.Paid;

        emit OrderCreated(orderId, productId, msg.sender, product.price);
    }

    // ---------------------------------------------------------------------
    // Acceptance (collateral lock)
    // ---------------------------------------------------------------------

    /// @notice Physical track: seller locks d_S(R) and commits to shipping.
    function acceptPhysicalOrder(uint256 orderId) external payable nonReentrant {
        _accept(orderId, ProductType.Physical);
    }

    /// @notice Digital track: seller locks d_S(R) before revealing the key.
    function acceptDigitalOrder(uint256 orderId) external payable nonReentrant {
        _accept(orderId, ProductType.Digital);
    }

    function _accept(uint256 orderId, ProductType expectedTrack) private {
        Order storage order = _order(orderId);
        if (order.status != OrderStatus.Paid) revert InvalidOrderStatus();
        if (order.productType != expectedTrack) revert InvalidProductType();
        if (msg.sender != order.seller) revert OnlySeller();

        // Uses the snapshot taken when the order was created.
        uint256 required = order.sellerCollateral;
        if (msg.value < required) revert InsufficientCollateral();
        if (msg.value > required) revert ExcessiveCollateral();

        order.status = OrderStatus.Accepted;
        order.stateUpdatedAt = block.timestamp;

        emit OrderAccepted(orderId, required);
    }

    // ---------------------------------------------------------------------
    // Physical lifecycle
    // ---------------------------------------------------------------------

    function markShipped(uint256 orderId, string calldata shippingProofCID) external nonReentrant {
        Order storage order = _order(orderId);
        if (order.status != OrderStatus.Accepted) revert InvalidOrderStatus();
        if (order.productType != ProductType.Physical) revert InvalidProductType();
        if (msg.sender != order.seller) revert OnlySeller();

        order.shippingProofCID = shippingProofCID;
        order.status = OrderStatus.Shipped;
        order.stateUpdatedAt = block.timestamp;

        emit OrderShipped(orderId, shippingProofCID);
    }

    /// @notice Buyer confirms receipt; also usable on the digital track to skip
    ///         the rest of the challenge window.
    function confirmDelivery(uint256 orderId) external nonReentrant {
        Order storage order = _order(orderId);
        if (msg.sender != order.buyer) revert OnlyBuyer();

        if (order.productType == ProductType.Physical) {
            if (order.status != OrderStatus.Shipped) revert InvalidOrderStatus();
        } else {
            if (order.status != OrderStatus.KeyRevealed) revert InvalidOrderStatus();
        }

        _settle(order);
    }

    /// @notice Anyone may finalise a shipped order once the delivery window lapses.
    function claimDeliveryTimeout(uint256 orderId) external nonReentrant {
        Order storage order = _order(orderId);
        if (order.productType != ProductType.Physical) revert InvalidProductType();
        if (order.status != OrderStatus.Shipped) revert InvalidOrderStatus();
        if (block.timestamp < order.stateUpdatedAt + DELIVERY_TIMEOUT) revert TimeoutNotReached();

        _settle(order);
    }

    /// @notice Buyer cancels because the seller accepted but never shipped.
    function cancelUnshipped(uint256 orderId) external nonReentrant {
        Order storage order = _order(orderId);
        if (order.productType != ProductType.Physical) revert InvalidProductType();
        if (order.status != OrderStatus.Accepted) revert InvalidOrderStatus();
        if (msg.sender != order.buyer) revert OnlyBuyer();
        if (block.timestamp < order.stateUpdatedAt + SHIP_TIMEOUT) revert TimeoutNotReached();

        // Buyer is made whole and additionally receives the seller's collateral
        // as a penalty for non-delivery.
        uint256 refund = order.price + order.buyerDeposit + order.sellerCollateral;
        order.status = OrderStatus.Slashed;
        order.stateUpdatedAt = block.timestamp;

        engine.slashSeller(order.seller);
        if (refund > 0) vault.creditPending{value: refund}(order.buyer);

        emit OrderSlashed(orderId, 0, refund);
    }

    /// @notice Buyer cancels because the seller never accepted the order.
    function cancelUnaccepted(uint256 orderId) external nonReentrant {
        Order storage order = _order(orderId);
        if (order.status != OrderStatus.Paid) revert InvalidOrderStatus();
        if (msg.sender != order.buyer) revert OnlyBuyer();
        if (block.timestamp < order.createdAt + ACCEPT_TIMEOUT) revert TimeoutNotReached();

        uint256 refund = order.price + order.buyerDeposit;
        order.status = OrderStatus.Refunded;
        order.stateUpdatedAt = block.timestamp;

        // Restore the reserved unit. `createPhysicalOrder`/`createDigitalOrder`
        // decrement stock as soon as the order exists, so a buyer-initiated
        // cancellation MUST put it back: the goods never left the seller, and
        // this path costs the buyer nothing, so without the rollback anyone
        // could drain a listing by opening orders and letting them time out.
        //
        // The seller-fault paths (cancelUnshipped / cancelUnrevealed) do NOT
        // restore stock on purpose — there the seller is already slashed, and
        // keeping the unit consumed is part of the penalty.
        _products[order.productId].stock += 1;

        // No fraud occurred, so reputation is untouched.
        if (refund > 0) vault.creditPending{value: refund}(order.buyer);

        emit OrderRefunded(orderId, refund);
    }

    /**
     * @notice Mutual assured destruction: the buyer claims the goods are fake.
     * @dev Incentive analysis (the reason the split is what it is):
     *
     *        honest confirm : buyer pays P, receives goods worth P  -> net  0
     *        fake accusation: buyer pays P, burns P + d_B + d_S,
     *                         receives NOTHING back               -> net -P
     *
     *      If the price were refunded, a buyer who actually received a genuine
     *      item would burn only d_B (= 0.25 P) and get P back, i.e. walk away
     *      with the goods for 25% of the price — a guaranteed arbitrage, so the
     *      honest strategy would be strictly dominated. Burning the price as
     *      well makes the false accusation cost a full P on top of the deposit,
     *      so confirming delivery is the only rational choice when the goods are
     *      real, while a buyer who truly received a fake still recovers more
     *      than by confirming (they avoid paying for a worthless item).
     *
     *      Everything burned goes to the dead address: no fee recipient, no
     *      owner, nobody profits from the destruction.
     */
    function triggerMutuallyAssuredSlash(uint256 orderId) external nonReentrant {
        Order storage order = _order(orderId);
        if (order.productType != ProductType.Physical) revert InvalidProductType();
        if (order.status != OrderStatus.Shipped) revert InvalidOrderStatus();
        if (msg.sender != order.buyer) revert OnlyBuyer();

        // Nothing is refunded — see the incentive analysis above.
        uint256 refund = 0;
        uint256 burned = order.price + order.buyerDeposit + order.sellerCollateral;

        order.status = OrderStatus.Slashed;
        order.stateUpdatedAt = block.timestamp;

        engine.slashSeller(order.seller);

        if (burned > 0) _burn(burned);

        emit OrderSlashed(orderId, burned, refund);
    }

    // ---------------------------------------------------------------------
    // Digital lifecycle (FairSwap)
    // ---------------------------------------------------------------------

    /// @notice Seller reveals the symmetric key, opening the challenge window.
    function revealDigitalKey(uint256 orderId, bytes32 key) external nonReentrant {
        Order storage order = _order(orderId);
        if (order.productType != ProductType.Digital) revert InvalidProductType();
        if (order.status != OrderStatus.Accepted) revert InvalidOrderStatus();
        if (msg.sender != order.seller) revert OnlySeller();

        Product storage product = _products[order.productId];
        if (keccak256(abi.encodePacked(key)) != product.digitalMeta.keyHash) revert InvalidDigitalKey();

        order.revealedKey = key;
        order.status = OrderStatus.KeyRevealed;
        order.stateUpdatedAt = block.timestamp;

        emit DigitalKeyRevealed(orderId, key, product.digitalMeta.keyHash);
    }

    /// @notice Buyer cancels because the seller never revealed the key.
    function cancelUnrevealed(uint256 orderId) external nonReentrant {
        Order storage order = _order(orderId);
        if (order.productType != ProductType.Digital) revert InvalidProductType();
        if (order.status != OrderStatus.Accepted) revert InvalidOrderStatus();
        if (msg.sender != order.buyer) revert OnlyBuyer();
        if (block.timestamp < order.stateUpdatedAt + REVEAL_TIMEOUT) revert TimeoutNotReached();

        uint256 refund = order.price + order.sellerCollateral;
        order.status = OrderStatus.Slashed;
        order.stateUpdatedAt = block.timestamp;

        engine.slashSeller(order.seller);
        if (refund > 0) vault.creditPending{value: refund}(order.buyer);

        emit OrderSlashed(orderId, 0, refund);
    }

    /**
     * @notice Case 1 fraud proof: the committed plainRoot is unrelated to the
     *         encrypted tree. Convicts with a single node + one Merkle path.
     */
    function submitRootFraudProof(
        uint256 orderId,
        bytes32 encNode,
        bytes32[] calldata siblings
    ) external nonReentrant {
        Order storage order = _digitalOrderInChallenge(orderId);
        Product storage product = _products[order.productId];

        bool proven = FairSwapVerifier.verifyRootFraud(
            order.revealedKey,
            product.digitalMeta.plainRoot,
            product.digitalMeta.encRoot,
            encNode,
            siblings,
            product.digitalMeta.bmtDepth
        );
        if (!proven) revert NoFraudDetected();

        _convictDigitalFraud(order);
    }

    /**
     * @notice Case 2 fraud proof: an internal node does not hash its children.
     *         Requires three Merkle paths so the triple cannot be fabricated.
     */
    function submitNodeFraudProof(
        uint256 orderId,
        uint256 parentIndex,
        bytes32 parentNode,
        bytes32 leftNode,
        bytes32 rightNode,
        bytes32[] calldata parentSiblings,
        bytes32[] calldata leftSiblings,
        bytes32[] calldata rightSiblings
    ) external nonReentrant {
        Order storage order = _digitalOrderInChallenge(orderId);
        Product storage product = _products[order.productId];

        bool proven = FairSwapVerifier.verifyNodeFraud(
            order.revealedKey,
            product.digitalMeta.encRoot,
            parentIndex,
            parentNode,
            leftNode,
            rightNode,
            parentSiblings,
            leftSiblings,
            rightSiblings,
            product.digitalMeta.bmtDepth
        );
        if (!proven) revert NoFraudDetected();

        _convictDigitalFraud(order);
    }

    /// @notice Settle an honest digital order once the challenge window expires.
    function finalizeDigitalOrder(uint256 orderId) external nonReentrant {
        Order storage order = _order(orderId);
        if (order.productType != ProductType.Digital) revert InvalidProductType();
        if (order.status != OrderStatus.KeyRevealed) revert InvalidOrderStatus();
        if (block.timestamp < order.stateUpdatedAt + CHALLENGE_WINDOW) revert ChallengeWindowActive();

        _settle(order);
    }

    function _digitalOrderInChallenge(uint256 orderId) private view returns (Order storage order) {
        order = _order(orderId);
        if (order.productType != ProductType.Digital) revert InvalidProductType();
        if (order.status != OrderStatus.KeyRevealed) revert InvalidOrderStatus();
        if (msg.sender != order.buyer) revert OnlyBuyer();
        if (block.timestamp >= order.stateUpdatedAt + CHALLENGE_WINDOW) revert ChallengeWindowExpired();
    }

    /// @dev Fraud is proven: refund the buyer in full and hand them the
    ///      seller's collateral as a bounty, then wipe the seller's reputation.
    function _convictDigitalFraud(Order storage order) private {
        uint256 bounty = order.price + order.sellerCollateral;

        order.status = OrderStatus.FraudSlashed;
        order.stateUpdatedAt = block.timestamp;

        engine.slashSeller(order.seller);
        if (bounty > 0) vault.creditPending{value: bounty}(order.buyer);

        emit OrderFraudSlashed(order.orderId, bounty);
    }

    // ---------------------------------------------------------------------
    // Settlement
    // ---------------------------------------------------------------------

    /**
     * @dev Single settlement path for both tracks: pay the seller into the
     *      one-time stealth address, return the buyer's deposit, and insert the
     *      review commitment into the Poseidon tree so the buyer can later
     *      prove eligibility without linking their wallet.
     */
    function _settle(Order storage order) private {
        uint256 payout = order.price + order.sellerCollateral;
        uint256 deposit = order.buyerDeposit;

        order.status = OrderStatus.Completed;
        order.stateUpdatedAt = block.timestamp;

        if (payout > 0) {
            vault.creditStealth{value: payout}(
                order.stealthAddress,
                order.ephemeralPubKey,
                order.viewTag
            );
        }
        if (deposit > 0) {
            vault.creditPending{value: deposit}(order.buyer);
        }

        // Only completed orders earn a review commitment in the tree, which is
        // what makes the ZK review unforgeable: the circuit can only prove
        // membership of a leaf that this line created.
        tree.insert(uint256(order.reviewCommitment));

        emit OrderCompleted(order.orderId, order.stealthAddress, payout);
    }

    // ---------------------------------------------------------------------
    // Anonymous ZK review
    // ---------------------------------------------------------------------

    /**
     * @notice Submit a Groth16-proven review. Callable by ANYONE (typically the
     *         untrusted relayer) — the proof, not the caller, carries the
     *         authority.
     * @param a Groth16 proof point A.
     * @param b Groth16 proof point B (inner pairs already swapped off-chain).
     * @param c Groth16 proof point C.
     * @param root Poseidon root the commitment was inserted into.
     * @param nullifierHash Poseidon(nullifier, productId) — replay guard.
     * @param productId Product being reviewed.
     * @param rating 1..5, bound inside the circuit.
     * @param reviewCidHash keccak256(reviewCid) mod SNARK_SCALAR_FIELD.
     * @param reviewCid IPFS CID of the review body.
     */
    function submitAnonymousReview(
        uint256[2] calldata a,
        uint256[2][2] calldata b,
        uint256[2] calldata c,
        uint256 root,
        uint256 nullifierHash,
        uint256 productId,
        uint256 rating,
        uint256 reviewCidHash,
        string calldata reviewCid
    ) external nonReentrant {
        if (rating < 1 || rating > 5) revert InvalidRating();
        if (!tree.isKnownRoot(root)) revert UnknownMerkleRoot();
        if (usedNullifiers[bytes32(nullifierHash)]) revert NullifierAlreadyUsed();

        // The relayer must not be able to swap in a different review body: the
        // CID hash is recomputed here and compared with the proven signal.
        if (uint256(keccak256(bytes(reviewCid))) % SNARK_SCALAR_FIELD != reviewCidHash) {
            revert ReviewCidHashMismatch();
        }

        Product storage product = _products[productId];
        if (product.id == 0) revert UnknownProduct();

        uint256[5] memory publicSignals = [root, nullifierHash, productId, rating, reviewCidHash];
        if (!verifier.verifyProof(a, b, c, publicSignals)) revert InvalidZKProof();

        usedNullifiers[bytes32(nullifierHash)] = true;
        reviewsByProduct[productId] += 1;

        engine.applyRating(product.seller, uint8(rating));

        emit AnonymousReviewSubmitted(productId, product.seller, nullifierHash, uint8(rating), reviewCid);
    }

    // ---------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------

    function getProduct(uint256 productId) external view returns (Product memory) {
        Product memory product = _products[productId];
        if (product.id == 0) revert UnknownProduct();
        return product;
    }

    function getOrder(uint256 orderId) external view returns (Order memory) {
        Order memory order = _orders[orderId];
        if (order.orderId == 0) revert UnknownOrder();
        return order;
    }

    /// @notice Collateral a seller would have to lock for a given price right now.
    function previewCollateral(address seller, uint256 price) external view returns (uint256) {
        return engine.collateralFor(seller, price);
    }

    // ---------------------------------------------------------------------
    // Internal helpers
    // ---------------------------------------------------------------------

    function _activeProduct(uint256 productId) private view returns (Product storage product) {
        product = _products[productId];
        if (product.id == 0) revert UnknownProduct();
        if (!product.isActive) revert ProductInactive();
        if (product.stock == 0) revert OutOfStock();
    }

    function _order(uint256 orderId) private view returns (Order storage order) {
        order = _orders[orderId];
        if (order.orderId == 0) revert UnknownOrder();
    }

    function _burn(uint256 amount) private {
        (bool ok, ) = payable(BURN_ADDRESS).call{value: amount}("");
        // A failed burn is a transfer failure, not a zero-amount problem.
        if (!ok) revert EthTransferFailed();
    }
}
