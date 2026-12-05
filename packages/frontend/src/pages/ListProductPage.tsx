/**
 * `/sell` — dual-track listing form.
 *
 * Digital listings do the real work: the file never leaves the browser in
 * plaintext. It is chunked, encrypted with a fresh symmetric key, turned into a
 * ciphertext merkle tree **inside the worker**, and only the ciphertext bundle +
 * a public metadata document are uploaded. The key is revealed on-chain at
 * delivery time, which is exactly what makes the FairSwap fraud proof possible.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { parseEther } from 'viem';
import { useAccount, useReadContract, useWriteContract } from 'wagmi';

import { publicClient } from '@/config/chain';
import { BPS_DENOMINATOR, BUYER_DEPOSIT_BPS, MAX_LISTING_BYTES } from '@/config/constants';
import { CORE_ABI, CORE_ADDRESS } from '@/config/contracts';
import { Button, Field, Note, Panel, ProgressBar, SectionTitle, Stat } from '@/components/ui';
import { IdentityStatus } from '@/components/IdentityStatus';
import { useIdentityKeys } from '@/hooks/useIdentityKeys';
import { useWalletReady } from '@/hooks/useWalletReady';
import { productIdFromReceipt } from '@/lib/events';
import { formatBytes, formatEth } from '@/lib/format';
import { downloadJson } from '@/lib/bmt';
import type { ProductMetadata } from '@/lib/bmtTypes';
import { uploadBytes, uploadJson, IPFS_MODE } from '@/services/ipfsService';
import { runWorkerJob } from '@/services/workerClient';
import { pushInspection } from '@/store/inspector';
import { listingKeyId, useListingKeys } from '@/store/listingKeys';
import type { BuildBundleResult, WorkerProgress } from '@/workers/protocol';

type Track = 'physical' | 'digital';

interface BuiltBundle extends BuildBundleResult {
  fileName: string;
  mimeType: string;
}

export function ListProductPage() {
  const navigate = useNavigate();
  const { address, isConnected } = useAccount();
  const { writeContractAsync } = useWriteContract();
  const identity = useIdentityKeys();
  const wallet = useWalletReady();

  const [track, setTrack] = useState<Track>('physical');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [priceEth, setPriceEth] = useState('0.5');
  const [stock, setStock] = useState('5');
  const [category, setCategory] = useState('');
  const [image, setImage] = useState<string | undefined>();

  const [bundle, setBundle] = useState<BuiltBundle | undefined>();
  const [pickedFile, setPickedFile] = useState<File | undefined>();
  const [progress, setProgress] = useState<WorkerProgress | undefined>();
  const [building, setBuilding] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [tamperMode, setTamperMode] = useState<'off' | 'root' | 'node'>('off');
  const [dragging, setDragging] = useState(false);

  const fileInput = useRef<HTMLInputElement>(null);

  const priceWei = useMemo(() => {
    try {
      return parseEther(priceEth || '0');
    } catch {
      return 0n;
    }
  }, [priceEth]);

  // Live collateral preview: what the seller will have to lock on accept.
  const { data: collateralPreview } = useReadContract({
    address: CORE_ADDRESS,
    abi: CORE_ABI,
    functionName: 'previewCollateral',
    args: address ? [address, priceWei] : undefined,
    query: { enabled: Boolean(address) && priceWei > 0n },
  });

  /** Monotonic token: a rebuild supersedes any in-flight one. */
  const buildToken = useRef(0);

  const buildBundle = useCallback(async (file: File, mode: 'off' | 'root' | 'node') => {
    const token = (buildToken.current += 1);
    setError(undefined);
    setBundle(undefined);

    if (file.size > MAX_LISTING_BYTES) {
      setError(
        `file is ${formatBytes(file.size)} — the demo cap is ${formatBytes(MAX_LISTING_BYTES)} ` +
          'because the ciphertext bundle is ~2× the padded size and must fit the 5 MiB offline store',
      );
      return;
    }

    setBuilding(true);
    try {
      const fileBytes = new Uint8Array(await file.arrayBuffer());
      const tamperIndex = mode === 'root' ? 1 : mode === 'node' ? 2 : undefined;

      const result = await runWorkerJob(
        'BUILD_FAIRSWAP_BUNDLE',
        {
          fileName: file.name,
          mimeType: file.type || 'application/octet-stream',
          fileBytes,
          tamperIndex,
        },
        setProgress,
      );

      // A newer build started while this one was proving: drop the stale result.
      if (token !== buildToken.current) return;

      const built: BuiltBundle = {
        ...result,
        fileName: file.name,
        mimeType: file.type || 'application/octet-stream',
      };
      setBundle(built);

      pushInspection('fairswap', tamperIndex ? 'Encrypted BMT (tampered on purpose)' : 'Encrypted BMT built', {
        fileName: file.name,
        fileLength: result.fileLength,
        plaintextBytes: fileBytes.byteLength,
        bmtDepth: result.depth,
        leafCount: result.leafCount,
        nodeCount: result.nodeCount,
        ciphertextBytes: result.ciphertext.byteLength,
        plainRoot: result.plainRoot,
        encRoot: result.encRoot,
        keyHash: result.keyHash,
        key: result.key,
        tamperedIndex: result.tamperedIndex,
        scheme: 'E[i] = V[i] XOR keccak256(key, uint256(i))',
        leafBinding: 'keccak256(uint256(index), encNode)',
      });
    } catch (cause) {
      if (token === buildToken.current) {
        setError(cause instanceof Error ? cause.message : 'encryption failed');
      }
    } finally {
      if (token === buildToken.current) {
        setBuilding(false);
        setProgress(undefined);
      }
    }
  }, []);

  /**
   * The tamper switch changes the ciphertext tree, so picking a file and *then*
   * ticking the box used to publish an honest tree while the UI claimed
   * otherwise. The effect rebuilds whenever either input changes.
   */
  useEffect(() => {
    if (!pickedFile) return;
    void buildBundle(pickedFile, tamperMode);
  }, [pickedFile, tamperMode, buildBundle]);

  const onPickFile = useCallback((file: File) => {
    setPickedFile(file);
  }, []);

  const onDrop = useCallback(
    (event: React.DragEvent) => {
      event.preventDefault();
      setDragging(false);
      const file = event.dataTransfer.files?.[0];
      if (file) void onPickFile(file);
    },
    [onPickFile],
  );

  const onImage = useCallback(async (file: File) => {
    if (file.size > 220_000) {
      setError('thumbnail must stay under 220 KB (it is inlined into the metadata JSON)');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => setImage(typeof reader.result === 'string' ? reader.result : undefined);
    reader.readAsDataURL(file);
  }, []);

  const submit = useCallback(async () => {
    if (!address) {
      setError('connect a wallet first');
      return;
    }
    if (!name.trim()) {
      setError('a name is required');
      return;
    }
    if (priceWei <= 0n) {
      setError('price must be greater than zero');
      return;
    }
    if (track === 'digital' && !bundle) {
      setError('pick a file so the ciphertext bundle can be built');
      return;
    }

    const connector = await wallet.ensure();
    if (!connector) {
      setError('钱包连接状态已失效，请重新点击右上角 Connect Wallet');
      return;
    }

    setSubmitting(true);
    setError(undefined);

    try {
      let encryptedFileCID: string | undefined;

      if (track === 'digital' && bundle) {
        const uploaded = await uploadBytes(bundle.ciphertext, `${bundle.fileName}.bmt`);
        encryptedFileCID = uploaded.uri;
      }

      const metadata: ProductMetadata = {
        version: 1,
        name: name.trim(),
        description: description.trim(),
        type: track,
        image,
        category: category.trim() || undefined,
        createdAt: Math.floor(Date.now() / 1000),
        // Digital-only fields — `fileLength` is what makes the download lossless.
        ...(track === 'digital' && bundle
          ? {
              fileName: bundle.fileName,
              mimeType: bundle.mimeType,
              fileLength: bundle.fileLength,
              encryptedFileCID,
              plainRoot: bundle.plainRoot,
              encRoot: bundle.encRoot,
              keyHash: bundle.keyHash,
              bmtDepth: bundle.depth,
            }
          : {}),
      };

      const metadataRef = await uploadJson(metadata);

      const hash =
        track === 'digital' && bundle && encryptedFileCID
          ? await writeContractAsync({
              address: CORE_ADDRESS,
              abi: CORE_ABI,
              functionName: 'listDigitalProduct',
              args: [
                priceWei,
                1n, // single-unit by contract rule: the key is published on reveal
                metadataRef.uri,
                {
                  plainRoot: bundle.plainRoot as `0x${string}`,
                  encRoot: bundle.encRoot as `0x${string}`,
                  keyHash: bundle.keyHash as `0x${string}`,
                  bmtDepth: bundle.depth,
                  encryptedFileCID,
                },
              ],
              connector,
            })
          : await writeContractAsync({
              address: CORE_ADDRESS,
              abi: CORE_ABI,
              functionName: 'listPhysicalProduct',
              args: [priceWei, BigInt(Math.max(1, Number(stock) || 1)), metadataRef.uri],
              connector,
            });

      const receipt = await publicClient.waitForTransactionReceipt({ hash });

      // The id is in the event this transaction emitted — reading `nextProductId`
      // before sending is a race with any other seller.
      const productId = productIdFromReceipt(receipt.logs);
      if (productId === undefined) {
        throw new Error('listing mined but no ProductListed event was found in the receipt');
      }

      pushInspection('note', 'Listing submitted', {
        txHash: hash,
        productId: productId.toString(),
        track,
        priceWei: priceWei.toString(),
        metadataCID: metadataRef.uri,
        encryptedFileCID,
        storage: IPFS_MODE,
        idSource: 'ProductListed event in the receipt',
      });

      // Remember the symmetric key so the seller can reveal it from /orders
      // without re-uploading the file. Session-scoped: never sent anywhere.
      if (track === 'digital' && bundle) {
        useListingKeys.getState().remember(listingKeyId(productId), {
          key: bundle.key,
          fileName: bundle.fileName,
          keyHash: bundle.keyHash,
        });
      }

      navigate(`/product/${productId.toString()}`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'listing failed');
    } finally {
      setSubmitting(false);
    }
  }, [
    address,
    bundle,
    category,
    description,
    image,
    name,
    navigate,
    priceWei,
    stock,
    track,
    writeContractAsync,
  ]);

  return (
    <div className="grid gap-5 lg:grid-cols-[1.4fr_1fr]">
      <div className="space-y-5">
        <Panel className="p-5">
          <SectionTitle title="Listing" hint="Physical goods ship with an E2EE address; digital goods ship encrypted." />

          <div className="mb-4 inline-flex rounded-lg border border-ink-700 bg-ink-900 p-0.5">
            {(['physical', 'digital'] as Track[]).map((value) => (
              <button
                key={value}
                type="button"
                onClick={() => {
                  setTrack(value);
                  setPickedFile(undefined);
                  setBundle(undefined);
                }}
                className={
                  track === value
                    ? 'rounded-[6px] bg-ink-700 px-4 py-1.5 text-xs font-medium text-mist-100'
                    : 'rounded-[6px] px-4 py-1.5 text-xs text-mist-500 hover:text-mist-300'
                }
              >
                {value === 'physical' ? 'Physical' : 'Digital (FairSwap)'}
              </button>
            ))}
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Name" className="sm:col-span-2">
              <input className="input" value={name} onChange={(event) => setName(event.target.value)} placeholder="Mechanical keyboard, hand-lubed" />
            </Field>

            <Field label="Description" className="sm:col-span-2">
              <textarea
                className="input min-h-[80px]"
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                placeholder="What the buyer receives. For digital goods this is public — never put the file contents here."
              />
            </Field>

            <Field label="Price (ETH)">
              <input className="input font-mono" value={priceEth} onChange={(event) => setPriceEth(event.target.value)} inputMode="decimal" />
            </Field>

            <Field label={track === 'digital' ? 'Stock (locked to 1)' : 'Stock'}>
              <input
                className="input font-mono"
                value={track === 'digital' ? '1' : stock}
                disabled={track === 'digital'}
                onChange={(event) => setStock(event.target.value)}
                inputMode="numeric"
              />
            </Field>

            <Field label="Category (optional)">
              <input className="input" value={category} onChange={(event) => setCategory(event.target.value)} placeholder="hardware / dataset / art" />
            </Field>

            <Field label="Thumbnail (optional)">
              <input
                className="input file:mr-3 file:rounded file:border-0 file:bg-ink-700 file:px-2 file:py-1 file:text-xs file:text-mist-200"
                type="file"
                accept="image/*"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file) void onImage(file);
                }}
              />
            </Field>
          </div>
        </Panel>

        {track === 'digital' ? (
          <Panel className="p-5">
            <SectionTitle
              title="Encrypted payload"
              hint="The file is chunked into 32-byte leaves, encrypted node-by-node, and only the ciphertext is uploaded."
            />

            <div
              onDragOver={(event) => {
                event.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={onDrop}
              onClick={() => fileInput.current?.click()}
              className={
                dragging
                  ? 'cursor-pointer rounded-xl border-2 border-dashed border-cyan-400/60 bg-cyan-400/5 px-6 py-10 text-center'
                  : 'cursor-pointer rounded-xl border-2 border-dashed border-ink-600 px-6 py-10 text-center hover:border-ink-500'
              }
            >
              <input
                ref={fileInput}
                type="file"
                className="hidden"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file) onPickFile(file);
                  // Reset so picking the same file again still fires onChange.
                  event.target.value = '';
                }}
              />
              <p className="text-sm text-mist-200">Drop a file here, or click to pick one</p>
              <p className="mt-1 font-mono text-[11px] text-mist-700">
                cap {formatBytes(MAX_LISTING_BYTES)} · processed in a Web Worker · never uploaded in plaintext
              </p>
            </div>

            <label className="mt-3 flex items-start gap-2 rounded-lg border border-amber-500/25 bg-amber-500/5 px-3 py-2">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={tamperMode !== 'off'}
                onChange={(event) => setTamperMode(event.target.checked ? 'root' : 'off')}
              />
              <span className="text-[12px] leading-relaxed text-amber-200/90">
                <strong>Simulate Malicious Seller (Corrupt BMT Node)</strong> — encrypts a tree whose
                node does not hash correctly, so the buyer can prove fraud on-chain in one click.
                <span className="mt-1 block font-mono text-[11px] text-amber-300/70">
                  tamperIndex = {tamperMode === 'off' ? 'none' : tamperMode === 'root' ? '1 (root)' : '2 (leaf)'}
                </span>
              </span>
            </label>

            {tamperMode !== 'off' ? (
              <div className="mt-2 flex gap-2">
                {(['root', 'node'] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => setTamperMode(mode)}
                    className={
                      tamperMode === mode
                        ? 'rounded border border-amber-400/50 bg-amber-400/10 px-2 py-1 font-mono text-[11px] text-amber-200'
                        : 'rounded border border-ink-600 px-2 py-1 font-mono text-[11px] text-mist-500'
                    }
                  >
                    {mode === 'root' ? 'corrupt root (case 1)' : 'corrupt internal node (case 2)'}
                  </button>
                ))}
              </div>
            ) : null}

            {building && progress ? (
              <div className="mt-4">
                <ProgressBar percent={progress.percent} phase={progress.phase} detail={progress.detail} />
              </div>
            ) : null}

            {bundle ? (
              <div className="mt-4 space-y-3">
                <div className="grid gap-2 sm:grid-cols-2">
                  <Stat label="file" value={bundle.fileName} hint={`${formatBytes(bundle.fileLength)} · ${bundle.mimeType}`} />
                  <Stat label="bmt" value={`depth ${bundle.depth}`} hint={`${bundle.leafCount} leaves · ${bundle.nodeCount} nodes`} />
                  <Stat label="plainRoot" value={<span className="text-[11px]">{bundle.plainRoot.slice(0, 18)}…</span>} />
                  <Stat label="encRoot" value={<span className="text-[11px]">{bundle.encRoot.slice(0, 18)}…</span>} />
                  <Stat label="keyHash" value={<span className="text-[11px]">{bundle.keyHash.slice(0, 18)}…</span>} />
                  <Stat label="ciphertext" value={formatBytes(bundle.ciphertext.byteLength)} hint={`built in ${bundle.elapsedMs} ms`} />
                </div>

                {bundle.tamperedIndex !== undefined ? (
                  <Note tone="warn" title={`Tampered node #${bundle.tamperedIndex}`}>
                    The committed <span className="font-mono">plainRoot</span> no longer matches this
                    ciphertext. The buyer will localise the break and submit a fraud proof — this is
                    the live demo of FairSwap.
                  </Note>
                ) : null}

                <div className="flex gap-2">
                  <Button onClick={() => downloadJson({ ...bundle, ciphertext: undefined, exportedKey: bundle.key }, `${bundle.fileName}.keys.json`)}>
                    Export key (demo only)
                  </Button>
                  <Button
                    variant="ghost"
                    onClick={() => {
                      setPickedFile(undefined);
                      setBundle(undefined);
                    }}
                  >
                    Discard
                  </Button>
                </div>
              </div>
            ) : null}
          </Panel>
        ) : null}

        {error ? <Note tone="bad">{error}</Note> : null}
      </div>

      <div className="space-y-4">
        <Panel className="p-5">
          <SectionTitle
            title="Seller identity"
            hint="Buyers encrypt the shipping address to these keys and derive the payout address from them."
          />
          <IdentityStatus />
          {identity.keys && !identity.registered ? (
            <div className="mt-2">
              <Note tone="warn">
                Register before you publish: an unregistered seller cannot receive a private order,
                because the buyer has no public key to encrypt to.
              </Note>
            </div>
          ) : null}
        </Panel>

        <Panel className="p-5">
          <SectionTitle title="Collateral preview" hint="Snapshotted at order creation, locked by the seller on accept." />
          <div className="space-y-2">
            <Stat
              label="you must lock"
              value={collateralPreview !== undefined ? `${formatEth(collateralPreview as bigint)} ETH` : '—'}
              hint="d_S(R) = price × rate(R)"
            />
            <Stat label="price" value={`${formatEth(priceWei)} ETH`} />
            <Stat
              label="buyer deposit"
              value={
                track === 'physical'
                  ? `${formatEth((priceWei * BUYER_DEPOSIT_BPS) / BPS_DENOMINATOR)} ETH`
                  : '0 ETH'
              }
              hint={
                track === 'physical'
                  ? '25% honesty bond, refunded on confirmation'
                  : 'digital orders carry no buyer deposit — the seller locks collateral instead'
              }
            />
          </div>

          <div className="mt-4">
            <Button variant="primary" className="w-full" onClick={() => void submit()} loading={submitting} disabled={!isConnected || building}>
              {isConnected ? 'Publish listing' : 'Connect a wallet to list'}
            </Button>
            <p className="mt-2 text-center font-mono text-[10px] text-mist-700">
              metadata + ciphertext → {IPFS_MODE === 'pinata' ? 'Pinata' : 'relayer offline store'}
            </p>
          </div>
        </Panel>

        <Note tone="neutral" title="What goes on-chain">
          Only roots and hashes: <span className="font-mono">plainRoot</span>,{' '}
          <span className="font-mono">encRoot</span>, <span className="font-mono">keyHash</span>, the
          BMT depth and the metadata CID. The file itself stays encrypted on IPFS, and the key is
          published only when the seller reveals it.
        </Note>
      </div>
    </div>
  );
}
