/**
 * `/product/:id` — checkout + review feed.
 *
 * Checkout is where the privacy story becomes concrete:
 *   1. the shipping address is encrypted to the seller's X25519 key (ECIES),
 *   2. the payment goes to a one-time EIP-5564 stealth address derived from the
 *      seller's meta-address,
 *   3. a Poseidon commitment is reserved for a future anonymous review,
 *   4. the buyer walks away with a receipt JSON — the only thing that can ever
 *      prove they were eligible to review.
 */

import { useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  buildReviewReceipt,
  computeCommitment,
  deriveStealthAddress,
  encryptShippingAddress,
  generateReviewSecrets,
  type EncryptedEnvelope,
  type ReviewReceipt,
  type ShippingAddress,
} from '@shadow-bazaar/shared-crypto';
import { useQuery } from '@tanstack/react-query';
import { toHex } from 'viem';
import { useAccount, useReadContract, useWriteContract } from 'wagmi';

import { publicClient } from '@/config/chain';
import { BPS_DENOMINATOR, BUYER_DEPOSIT_BPS } from '@/config/constants';
import { CORE_ABI, CORE_ADDRESS, VAULT_ABI, VAULT_ADDRESS } from '@/config/contracts';
import { Button, Copyable, Empty, Field, Modal, Note, Panel, Pill, SectionTitle, Stat } from '@/components/ui';
import { useProduct, useReviews, useSellerStats } from '@/hooks/useProtocolData';
import { useWalletReady } from '@/hooks/useWalletReady';
import { orderIdFromReceipt } from '@/lib/events';
import { formatBps, formatEth, shortAddress } from '@/lib/format';
import { downloadJson } from '@/lib/bmt';
import type { ReviewFeedItem } from '@/hooks/useProtocolData';
import { fetchJson, uploadJson } from '@/services/ipfsService';
import { pushInspection } from '@/store/inspector';

const EMPTY_SHIPPING: ShippingAddress = {
  name: '',
  phone: '',
  address: '',
  notes: '',
};

interface CheckoutResult {
  orderId: string;
  receipt: ReviewReceipt;
  stealthAddress: string;
  ephemeralPubKey: string;
  viewTag: number;
  envelope?: EncryptedEnvelope;
  shippingCID?: string;
}

export function ProductDetailPage() {
  const { id } = useParams<{ id: string }>();
  const productId = id ? BigInt(id) : undefined;

  const { product, metadata, isLoading } = useProduct(productId);
  const stats = useSellerStats(product ? [product.seller] : []);
  const { data: reviews } = useReviews(productId);

  const { address, isConnected } = useAccount();
  const { writeContractAsync } = useWriteContract();
  const wallet = useWalletReady();

  const [shipping, setShipping] = useState<ShippingAddress>(EMPTY_SHIPPING);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [result, setResult] = useState<CheckoutResult | undefined>();

  // The seller's registered public keys: needed for ECIES and for the stealth
  // address. Without them a private purchase is impossible, so the UI blocks.
  const { data: identity } = useReadContract({
    address: VAULT_ADDRESS,
    abi: VAULT_ABI,
    functionName: 'getIdentity',
    args: product ? [product.seller] : undefined,
    query: { enabled: Boolean(product) },
  });

  const sellerIdentity = identity as
    | { encryptionPubKey: string; spendingPubKey: string; viewingPubKey: string; registered: boolean }
    | undefined;

  const sellerStats = product ? stats[product.seller.toLowerCase()] : undefined;

  // Single source of truth for the 25% honesty bond (see config/constants).
  const buyerDeposit = product ? (product.price * BUYER_DEPOSIT_BPS) / BPS_DENOMINATOR : 0n;
  const totalPhysical = product ? product.price + buyerDeposit : 0n;

  const collateralAtOrder = useMemo(() => {
    if (!product || !sellerStats) return undefined;
    return (product.price * BigInt(sellerStats.collateralBps)) / 10_000n;
  }, [product, sellerStats]);

  async function checkout() {
    if (!product || !address || !sellerIdentity?.registered) {
      setError('the seller has not registered identity keys yet — a private checkout is impossible');
      return;
    }

    const connector = await wallet.ensure();
    if (!connector) {
      setError('钱包连接状态已失效，请重新点击右上角 Connect Wallet');
      return;
    }

    setBusy(true);
    setError(undefined);

    try {
      // 1. One-time payout address (EIP-5564).
      const stealth = deriveStealthAddress(sellerIdentity.spendingPubKey, sellerIdentity.viewingPubKey);

      pushInspection('stealth', 'One-time stealth address derived', {
        scheme: 'EIP-5564 / schemeId 1',
        sellerSpendingPubKey: sellerIdentity.spendingPubKey,
        sellerViewingPubKey: sellerIdentity.viewingPubKey,
        ephemeralPrivateKey: 'r (never leaves this tab)',
        ephemeralPubKey: stealth.ephemeralPubKey,
        sharedSecret: 'S = r · P_view',
        h: 'keccak256(compressed(S))',
        viewTag: stealth.viewTag,
        stealthAddress: stealth.stealthAddress,
        formula: 'P_stealth = P_spend + (h mod n)·G',
      });

      // 2. E2EE shipping address (physical only).
      let envelope: EncryptedEnvelope | undefined;
      let shippingCID: string | undefined;
      if (product.type === 'physical') {
        if (!shipping.name.trim() || !shipping.address.trim()) {
          throw new Error('a name and a delivery address are required for a physical order');
        }
        envelope = await encryptShippingAddress(shipping, sellerIdentity.encryptionPubKey);
        pushInspection('ecies', 'Shipping address sealed (ECIES-X25519)', {
          recipientEncryptionPubKey: sellerIdentity.encryptionPubKey,
          ephemeralPubKey: envelope.epk,
          iv: envelope.iv,
          ciphertext: `${envelope.ct.slice(0, 48)}…`,
          kdf: 'HKDF-SHA256(shared, salt=epk, info=shadowbazaar/v1/e2ee/shipping)',
          aead: 'AES-256-GCM',
          plaintextFields: Object.keys(shipping),
        });
        shippingCID = (await uploadJson(envelope)).uri;
      }

      // 3. Review commitment: Poseidon(secret, nullifier, productId).
      const secrets = generateReviewSecrets();
      const commitment = await computeCommitment(secrets.secret, secrets.nullifier, product.id);
      const commitmentHex = toHex(commitment, { size: 32 });

      pushInspection('groth16', 'Review commitment reserved', {
        formula: 'commitment = Poseidon(secret, nullifier, productId)',
        secretBits: 248,
        productId: product.id.toString(),
        commitment: commitmentHex,
        note: 'the pre-image stays in your receipt; it is never sent anywhere',
      });

      const hash =
        product.type === 'physical'
          ? await writeContractAsync({
              address: CORE_ADDRESS,
              abi: CORE_ABI,
              functionName: 'createPhysicalOrder',
              args: [
                product.id,
                stealth.stealthAddress as `0x${string}`,
                stealth.ephemeralPubKey as `0x${string}`,
                stealth.viewTag,
                commitmentHex,
                shippingCID!,
              ],
              value: totalPhysical,
              connector,
            })
          : await writeContractAsync({
              address: CORE_ADDRESS,
              abi: CORE_ABI,
              functionName: 'createDigitalOrder',
              args: [
                product.id,
                stealth.stealthAddress as `0x${string}`,
                stealth.ephemeralPubKey as `0x${string}`,
                stealth.viewTag,
                commitmentHex,
              ],
              value: product.price,
              connector,
            });

      const txReceipt = await publicClient.waitForTransactionReceipt({ hash });

      // Take the id from the OrderCreated event rather than from a pre-read of
      // `nextOrderId` (another buyer may have taken that id in between).
      const orderId = orderIdFromReceipt(txReceipt.logs);
      if (orderId === undefined) {
        throw new Error('order mined but no OrderCreated event was found in the receipt');
      }

      pushInspection('collateral', 'Order funded', {
        orderId: orderId.toString(),
        price: product.price.toString(),
        buyerDeposit: buyerDeposit.toString(),
        sellerCollateralAtOrder: collateralAtOrder?.toString() ?? '0',
        rateBps: sellerStats?.collateralBps ?? 10_000,
        txHash: hash,
        idSource: 'OrderCreated event in the receipt',
      });

      const receipt = await buildReviewReceipt({
        productId: product.id,
        seller: product.seller,
        secret: secrets.secret,
        nullifier: secrets.nullifier,
      });

      setResult({
        orderId: orderId.toString(),
        receipt,
        stealthAddress: stealth.stealthAddress,
        ephemeralPubKey: stealth.ephemeralPubKey,
        viewTag: stealth.viewTag,
        envelope,
        shippingCID,
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'checkout failed');
    } finally {
      setBusy(false);
    }
  }

  if (isLoading) {
    return <Panel className="h-64 animate-pulse" />;
  }

  if (!product) {
    return (
      <Empty
        title="Product not found"
        hint="The id does not exist on this chain. Are you connected to the right network?"
      />
    );
  }

  const soldOut = product.stock === 0n || !product.isActive;
  const isSeller = Boolean(address) && address!.toLowerCase() === product.seller.toLowerCase();

  return (
    <div className="space-y-5">
      <Link to="/" className="inline-block font-mono text-[11px] text-mist-500 hover:text-mist-200">
        ← back to marketplace
      </Link>

      <div className="grid gap-5 lg:grid-cols-[1.35fr_1fr]">
        <div className="space-y-5">
          <Panel className="overflow-hidden">
            <div className="relative h-56 border-b border-ink-700/70 bg-ink-900">
              {metadata?.image ? (
                <img src={metadata.image} alt={metadata.name} className="h-full w-full object-cover" />
              ) : (
                <div className="flex h-full items-center justify-center bg-[radial-gradient(circle_at_25%_20%,rgba(34,211,238,0.16),transparent_55%),radial-gradient(circle_at_80%_75%,rgba(167,139,250,0.16),transparent_55%)]">
                  <span className="font-mono text-[10px] uppercase tracking-[0.35em] text-mist-700">
                    no preview
                  </span>
                </div>
              )}
              <div className="absolute left-3 top-3 flex gap-1.5">
                <Pill tone={product.type === 'digital' ? 'accent' : 'neutral'}>
                  {product.type.toUpperCase()}
                </Pill>
                {soldOut ? <Pill tone="warn">unavailable</Pill> : null}
              </div>
            </div>

            <div className="p-5">
              <h1 className="text-xl font-semibold tracking-tight text-mist-100">
                {metadata?.name ?? `Product #${product.id}`}
              </h1>
              <p className="mt-2 whitespace-pre-wrap text-[13px] leading-relaxed text-mist-500">
                {metadata?.description ?? 'No description published.'}
              </p>

              <div className="mt-4 grid gap-2 sm:grid-cols-3">
                <Stat label="price" value={`${formatEth(product.price)} ETH`} />
                <Stat label="stock" value={product.stock.toString()} />
                <Stat
                  label="seller"
                  value={<Copyable value={product.seller} display={shortAddress(product.seller)} />}
                />
              </div>

              <div className="mt-3 flex flex-wrap gap-2">
                <Pill tone="neutral">R {sellerStats?.reputation.toString() ?? '0'}</Pill>
                <Pill tone="info">{formatBps(sellerStats?.collateralBps ?? 10_000)} collateral</Pill>
                {sellerIdentity?.registered ? (
                  <Pill tone="good">identity registered</Pill>
                ) : (
                  <Pill tone="bad">no identity keys</Pill>
                )}
                {metadata?.fileLength ? (
                  <Pill tone="accent">{metadata.fileLength} bytes · {metadata.mimeType ?? 'file'}</Pill>
                ) : null}
              </div>
            </div>
          </Panel>

          <Panel className="p-5">
            <SectionTitle
              title="Anonymous reviews"
              hint="Groth16 proofs over the commitment tree — the reviewer is never linked to a wallet."
            />
            {!reviews || reviews.length === 0 ? (
              <Empty title="No reviews yet" hint="Reviews appear here after a buyer proves their commitment." />
            ) : (
              <ul className="space-y-2">
                {reviews.map((review) => (
                  <ReviewRow key={`${review.nullifierHash}`} review={review} />
                ))}
              </ul>
            )}
          </Panel>
        </div>

        <div className="space-y-4">
          <Panel className="p-5">
            <SectionTitle
              title="Private checkout"
              hint={
                product.type === 'physical'
                  ? 'Address is sealed to the seller; payment goes to a one-time stealth address.'
                  : 'Payment goes to a one-time stealth address; the file is decrypted locally after the key reveal.'
              }
            />

            <div className="mb-4 space-y-2">
              <Stat label="you pay" value={`${formatEth(product.type === 'physical' ? totalPhysical : product.price)} ETH`} hint={product.type === 'physical' ? 'price + 25% honesty deposit' : 'price only'} />
              <Stat
                label="seller locks on accept"
                value={collateralAtOrder !== undefined ? `${formatEth(collateralAtOrder)} ETH` : '—'}
                hint={`rate(R) = ${formatBps(sellerStats?.collateralBps ?? 10_000)}`}
              />
            </div>

            {product.type === 'physical' ? (
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="Full name" className="sm:col-span-2">
                  <input
                    className="input"
                    value={shipping.name}
                    onChange={(e) => setShipping({ ...shipping, name: e.target.value })}
                    placeholder="Recipient name"
                  />
                </Field>
                <Field label="Phone" className="sm:col-span-2">
                  <input
                    className="input"
                    value={shipping.phone}
                    onChange={(e) => setShipping({ ...shipping, phone: e.target.value })}
                    placeholder="Courier contact"
                  />
                </Field>
                <Field
                  label="Delivery address"
                  className="sm:col-span-2"
                  hint="Sealed with AES-256-GCM to the seller's X25519 key before it leaves this tab."
                >
                  <textarea
                    className="input min-h-[84px]"
                    value={shipping.address}
                    onChange={(e) => setShipping({ ...shipping, address: e.target.value })}
                    placeholder={'Street, number\nCity, postal code\nCountry'}
                  />
                </Field>
                <Field label="Delivery note (optional)" className="sm:col-span-2">
                  <input
                    className="input"
                    value={shipping.notes ?? ''}
                    onChange={(e) => setShipping({ ...shipping, notes: e.target.value })}
                    placeholder="Doorbell is broken / leave with the concierge"
                  />
                </Field>
              </div>
            ) : (
              <Note tone="neutral">
                No shipping data is collected. The seller publishes the ciphertext bundle; after the
                key reveal your browser decrypts it and verifies every node before saving the file.
              </Note>
            )}

            {error ? (
              <div className="mt-3">
                <Note tone="bad">{error}</Note>
              </div>
            ) : null}

            <Button
              variant="primary"
              className="mt-4 w-full"
              onClick={() => void checkout()}
              loading={busy}
              disabled={!isConnected || soldOut || isSeller || !sellerIdentity?.registered}
            >
              {soldOut
                ? 'Unavailable'
                : !isConnected
                  ? 'Connect a wallet'
                  : isSeller
                    ? 'You are the seller'
                    : !sellerIdentity?.registered
                      ? 'Seller has no identity keys'
                      : `Pay ${formatEth(product.type === 'physical' ? totalPhysical : product.price)} ETH privately`}
            </Button>

            <p className="mt-2 text-center font-mono text-[10px] text-mist-700">
              {isSeller
                ? 'switch to another account to place a private order'
                : `payment → ${shortAddress(product.seller)}'s one-time stealth address`}
            </p>
          </Panel>

          <Note tone="accent" title="What the seller can see">
            Your wallet address (it pays), the encrypted address blob, and the review commitment. Not
            the contents of the address, and never a link between you and the review you may leave
            later.
          </Note>
        </div>
      </div>

      <Modal
        open={Boolean(result)}
        onClose={() => setResult(undefined)}
        title="Order created — keep this receipt"
      >
        {result ? (
          <div className="space-y-4">
            <Note tone="good" title={`Order #${result.orderId} funded`}>
              The seller has not accepted yet. Your review receipt is the only proof that you are
              eligible to review this product — it is never uploaded and cannot be re-issued.
            </Note>

            <div className="grid gap-2 sm:grid-cols-2">
              <Stat label="stealth address" value={<Copyable value={result.stealthAddress} />} />
              <Stat label="view tag" value={result.viewTag} hint="first byte of keccak256(r·P_view)" />
              <Stat label="commitment" value={<span className="text-[11px]">{result.receipt.commitment.slice(0, 20)}…</span>} />
              <Stat label="ephemeral pubkey" value={<span className="text-[11px]">{result.ephemeralPubKey.slice(0, 20)}…</span>} />
            </div>

            <pre className="max-h-56 overflow-auto rounded-lg border border-ink-700 bg-ink-950/70 p-3 font-mono text-[11px] text-mist-300">
              {JSON.stringify(result.receipt, null, 2)}
            </pre>

            <div className="flex flex-wrap gap-2">
              <Button
                variant="primary"
                onClick={() =>
                  downloadJson(
                    { ...result.receipt, kind: 'shadowbazaar.review-receipt' },
                    `review-receipt-${result.receipt.productId}.json`,
                  )
                }
              >
                Download receipt JSON
              </Button>
              <Button onClick={() => downloadJson(result, `order-${result.orderId}.json`)}>
                Download order bundle
              </Button>
              <Button variant="ghost" onClick={() => setResult(undefined)}>
                Close
              </Button>
            </div>

            <p className="font-mono text-[10px] text-mist-700">
              Next: once the order completes, open /zk-review, drop this file in, and prove your
              rating with no wallet connected.
            </p>
          </div>
        ) : null}
      </Modal>
    </div>
  );
}

function ReviewRow({ review }: { review: ReviewFeedItem }) {
  // `reviewCid` is a content id, not the text. Resolve it, and fall back to the
  // raw string for older reviews (or a store that no longer has the blob).
  const { data: body } = useQuery({
    queryKey: ['review-body', review.reviewCid],
    enabled: Boolean(review.reviewCid),
    staleTime: Infinity,
    retry: false,
    queryFn: async () => {
      try {
        const parsed = await fetchJson<{ comment?: string }>(review.reviewCid);
        return typeof parsed?.comment === 'string' ? parsed.comment : undefined;
      } catch {
        return undefined;
      }
    },
  });

  const text = body ?? review.reviewCid ?? '—';

  return (
    <li className="rounded-lg border border-ink-700 bg-ink-900/50 px-3 py-2.5">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-1">
          {Array.from({ length: 5 }).map((_, index) => (
            <span
              key={index}
              className={index < review.rating ? 'text-amber-300' : 'text-ink-600'}
            >
              ★
            </span>
          ))}
          <span className="ml-2 font-mono text-[10px] text-mist-700">
            block {review.blockNumber.toString()}
          </span>
        </div>
        <span className="font-mono text-[10px] text-mist-700">
          nullifier {review.nullifierHash.toString(16).slice(0, 10)}…
        </span>
      </div>
      <p className="mt-1.5 whitespace-pre-wrap break-words text-[12px] leading-relaxed text-mist-300">
        {text}
      </p>
      {review.reviewCid ? (
        <p className="mt-1 break-all font-mono text-[10px] text-mist-700">cid {review.reviewCid}</p>
      ) : null}
    </li>
  );
}
