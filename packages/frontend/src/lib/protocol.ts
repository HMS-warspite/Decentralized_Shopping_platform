/**
 * Domain model shared by the pages.
 *
 * Chain structs are normalised into plain objects here so the UI never has to
 * deal with viem's tuple shapes, `bigint` formatting or enum indices.
 */

export type ProductType = 'physical' | 'digital';

/** `ProductType` enum on-chain. */
export const PRODUCT_TYPE_INDEX: Record<ProductType, number> = { physical: 0, digital: 1 };

/** `OrderStatus` enum on-chain, in declaration order. */
export const ORDER_STATUSES = [
  'Paid',
  'Accepted',
  'Shipped',
  'KeyRevealed',
  'Completed',
  'Refunded',
  'Slashed',
  'FraudSlashed',
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];

/** Human label + tone for each status. */
export const ORDER_STATUS_META: Record<OrderStatus, { label: string; tone: 'neutral' | 'info' | 'good' | 'warn' | 'bad' }> = {
  Paid: { label: 'Awaiting seller', tone: 'info' },
  Accepted: { label: 'Accepted', tone: 'info' },
  Shipped: { label: 'Shipped', tone: 'info' },
  KeyRevealed: { label: 'Key revealed', tone: 'warn' },
  Completed: { label: 'Completed', tone: 'good' },
  Refunded: { label: 'Refunded', tone: 'neutral' },
  Slashed: { label: 'Slashed', tone: 'bad' },
  FraudSlashed: { label: 'Fraud proven', tone: 'bad' },
};

export function orderStatusOf(value: number | bigint): OrderStatus {
  const index = Number(value);
  return ORDER_STATUSES[index] ?? 'Paid';
}

/** Digital commitment bundle as stored on-chain (`DigitalMeta`). */
export interface DigitalMetaView {
  plainRoot: string;
  encRoot: string;
  keyHash: string;
  bmtDepth: number;
  encryptedFileCID: string;
}

export interface ProductView {
  id: bigint;
  seller: `0x${string}`;
  type: ProductType;
  price: bigint;
  stock: bigint;
  metadataCID: string;
  isActive: boolean;
  digital: DigitalMetaView;
}

export interface OrderView {
  id: bigint;
  productId: bigint;
  buyer: `0x${string}`;
  seller: `0x${string}`;
  type: ProductType;
  price: bigint;
  buyerDeposit: bigint;
  sellerCollateral: bigint;
  stealthAddress: `0x${string}`;
  ephemeralPubKey: string;
  viewTag: number;
  reviewCommitment: string;
  encryptedShippingCID: string;
  shippingProofCID: string;
  revealedKey: string;
  createdAt: number;
  stateUpdatedAt: number;
  status: OrderStatus;
}

/** viem returns structs as objects; this narrows without trusting the shape. */
type Raw = Record<string, unknown>;

const asBig = (value: unknown): bigint => {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return BigInt(Math.trunc(value));
  if (typeof value === 'string') return BigInt(value);
  return 0n;
};

const asString = (value: unknown, fallback = ''): string =>
  typeof value === 'string' ? value : fallback;

const asNumber = (value: unknown, fallback = 0): number => {
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'string') return Number(value);
  return fallback;
};

export function normalizeProduct(raw: Raw): ProductView {
  const digital = (raw.digitalMeta ?? {}) as Raw;
  return {
    id: asBig(raw.id),
    seller: asString(raw.seller) as `0x${string}`,
    type: asNumber(raw.productType) === 1 ? 'digital' : 'physical',
    price: asBig(raw.price),
    stock: asBig(raw.stock),
    metadataCID: asString(raw.metadataCID),
    isActive: Boolean(raw.isActive),
    digital: {
      plainRoot: asString(digital.plainRoot),
      encRoot: asString(digital.encRoot),
      keyHash: asString(digital.keyHash),
      bmtDepth: asNumber(digital.bmtDepth),
      encryptedFileCID: asString(digital.encryptedFileCID),
    },
  };
}

export function normalizeOrder(raw: Raw): OrderView {
  return {
    id: asBig(raw.orderId),
    productId: asBig(raw.productId),
    buyer: asString(raw.buyer) as `0x${string}`,
    seller: asString(raw.seller) as `0x${string}`,
    type: asNumber(raw.productType) === 1 ? 'digital' : 'physical',
    price: asBig(raw.price),
    buyerDeposit: asBig(raw.buyerDeposit),
    sellerCollateral: asBig(raw.sellerCollateral),
    stealthAddress: asString(raw.stealthAddress) as `0x${string}`,
    ephemeralPubKey: asString(raw.ephemeralPubKey),
    viewTag: asNumber(raw.viewTag),
    reviewCommitment: asString(raw.reviewCommitment),
    encryptedShippingCID: asString(raw.encryptedShippingCID),
    shippingProofCID: asString(raw.shippingProofCID),
    revealedKey: asString(raw.revealedKey),
    createdAt: asNumber(raw.createdAt),
    stateUpdatedAt: asNumber(raw.stateUpdatedAt),
    status: orderStatusOf(asNumber(raw.status)),
  };
}

/** True when the order still needs buyer action (confirm / cancel / accuse). */
export function isBuyerActionable(status: OrderStatus): boolean {
  return status === 'Paid' || status === 'Shipped' || status === 'KeyRevealed';
}

/** True when the order still needs seller action (accept / ship / reveal). */
export function isSellerActionable(status: OrderStatus): boolean {
  return status === 'Paid' || status === 'Accepted';
}
