# ShadowBazaar

**A zero-commission decentralized marketplace where the chain never learns who bought what.**

Physical goods, digital goods, payments, and reviews all settle on-chain — but the buyer's address,
the delivery address, the payment destination, and the reviewer's identity are never linked to a
wallet that anyone can look up. There is no fee recipient, no admin key, and no off-chain order book.

```
        ┌──────────────────────────────────────────────────────────────────┐
        │  Browser (untrusted client)                                      │
        │  X25519 ECIES · Poseidon · Groth16 prover · FairSwap BMT · EIP-5564│
        └───────────────┬──────────────────────────────┬───────────────────┘
                        │ encrypted blobs (IPFS)       │ signed, pre-flighted HTTP
                        ▼                              ▼
        ┌───────────────────────────┐   ┌──────────────────────────────────┐
        │  Content-addressed store  │   │  Untrusted relayer (no keys of    │
        │  Pinata / local dev store │   │  its own beyond a gas wallet)     │
        └───────────────────────────┘   └───────────────┬──────────────────┘
                                                        │ staticCall → serial queue
                                                        ▼
        ┌──────────────────────────────────────────────────────────────────┐
        │  ShadowBazaarCore · StealthEscrowVault · ReputationEngine          │
        │  IncrementalPoseidonTree · Groth16Verifier · FairSwapVerifier      │
        └──────────────────────────────────────────────────────────────────┘
```

---

## Table of contents

- [The four innovations](#the-four-innovations)
- [Measured cost](#measured-cost)
- [Quick start](#quick-start)
- [Six-minute walkthrough](#six-minute-walkthrough)
- [Repository layout](#repository-layout)
- [Verification](#verification)
- [Security considerations & known trade-offs](#security-considerations--known-trade-offs)

---

## The four innovations

### 1 · Dynamic collateral priced by reputation

A seller's deposit is not a constant. It is a function of their track record:

```
rate(R) = clamp( 10 000 · (1 − β · ln(1 + R)) , 2 000 , 10 000 )   bps,  β = 0.15
d_S(R)  = price · rate(R)
```

| reputation R | ln(1+R) | rate  | collateral on a 1 ETH order |
| -----------: | ------: | ----: | --------------------------: |
|            0 |   0.000 | 100 % |                     1.00000 |
|           10 |   2.398 | 64.0 %|                     0.64034 |
|           15 |   2.773 | 58.4 %|                     0.58408 |
|           50 |   3.932 | 41.0 %|                     0.41021 |
|          150 |   5.017 | 24.7 %|                     0.24738 |
|          ≥207|   ≥5.34 | 20.0 %|                     0.20000 |

Two properties make this safe rather than cosmetic:

- **Snapshot, not lookup.** The ratio is read when the order is created and frozen in the order
  struct. Farming reputation cannot lower the collateral of an order that already exists.
- **The curve is computed on-chain in integers.** `ln(1+R)` is a range-reduced atanh series in
  WAD fixed point (`FixedPointLog.sol`), deterministic across EVM clients, with a hard revert below
  `x = 1` instead of a silently wrong sign.

### 2 · Anonymous reviews: Groth16 over a commitment tree

When an order settles, the buyer's `Poseidon(secret, nullifier, productId)` is appended to a
depth-16 incremental Merkle tree. A review is a proof of membership plus a bounded rating:

```
public signals (in circuit order)
  [ root, nullifierHash, productId, rating, reviewCidHash ]

constraints
  commitment  = Poseidon(secret, nullifier, productId)   ∈ tree(root, path)
  nullifier   = Poseidon(nullifier, productId)           one review per purchase
  rating      ∈ [1, 5]                                    comparators inside the circuit
  reviewCidHash = keccak256(reviewCid) mod p              binds the exact body
```

Nothing in the proof identifies the reviewer. The relayer that submits it never sees a wallet
signature, which is why `/zk-review` works with **no wallet connected and 0 ETH**.

The review body is published to IPFS and only its CID hash goes on-chain, so the proof commits to
the exact text without paying for calldata.

### 3 · FairSwap: `O(log N)` fraud localisation for digital goods

The seller encrypts the file as a binary Merkle tree with a fresh symmetric key `k`:

```
V[i]  = plaintext node i                      (1-indexed heap, N..2N-1 are leaves)
E[i]  = V[i] ⊕ keccak256(k ‖ uint256(i))      node-wise stream cipher
leaf  = keccak256(uint256(i) ‖ E[i])          ciphertext tree over 0..2N-1
```

The seller commits `plainRoot`, `encRoot`, `keyHash = keccak256(k)`, and the depth. On delivery
they reveal `k`; the buyer decrypts locally and checks every node. A lie is always localisable to a
single triple:

- **case 1** — `V[1] ≠ plainRoot`: one ciphertext node + one path proves it;
- **case 2** — `V[p] ≠ H(V[2p] ‖ V[2p+1])`: three nodes + three paths prove it.

Either proof costs `O(log N)` calldata and slashes the seller, pays the buyer `price + collateral`,
and resets the seller's reputation to zero.

### 4 · Stealth settlement: EIP-5564 + gasless EIP-712 withdrawal

Every order pays into a one-time address derived from the seller's meta-address:

```
S         = r · P_view                      (buyer-side ECDH, r is ephemeral)
h         = keccak256(compressed(S))
viewTag   = h[0]                            1 byte, filters 255/256 of the feed
P_stealth = P_spend + (h mod n) · G
```

The seller scans `Announcement` logs, discards almost everything on the view tag alone, and recovers
the key only for real hits. Spending needs no gas from the stealth address: the seller signs an
EIP-712 `StealthWithdrawal` offline and any relayer can submit it. The address can stay at 0 ETH
forever.

**Why the mutual-burn split was changed.** The original design refunded the price when a buyer
accused a seller of fraud, which is arbitrageable: a buyer holding *genuine* goods could burn only
the 25 % deposit and keep the item. The price is now burned together with both deposits.

| strategy, assuming the goods are genuine (value `+P`) | cash flow | net |
| --- | --- | --: |
| confirm delivery | pay `P`, deposit `d_B` refunded | `0` |
| false accusation | pay `P + d_B = 1.25P`, all burned, no refund, keep goods worth `P` | `−0.25P` |

So a false accusation is **strictly worse than honesty** (`−0.25P < 0`): the buyer voluntarily gives
up an extra `0.25P` on top of the item's value. That sacrifice is the point — it buys mutual
destruction. The seller loses the escrowed price `P`, their collateral `d_S(R)` and their entire
reputation, so a buyer who really did receive a fake can still burn the fraudster down at a bounded,
predictable cost to themselves. The threat is what deters counterfeiting upstream, not the payoff.

---

## Measured cost

Hardhat, optimizer on (200 runs), `viaIR` where the source needs it. Numbers from
`packages/contracts/gas-report.txt` (102-test suite) and a live E2E run.

| Operation | Gas (avg) | Note |
| --- | ---: | --- |
| `createPhysicalOrder` | 409 393 | price + 25 % deposit escrowed |
| `confirmDelivery` | 813 439 | payout + Poseidon insert + stealth announce |
| `submitAnonymousReview` | 346 916 | Groth16 pairing dominates |
| `submitNodeFraudProof` | 127 944 | 3 nodes + 3 paths |
| `submitRootFraudProof` | 123 203 | 1 node + 1 path |
| `triggerMutuallyAssuredSlash` | 102 999 | burns 3 balances |
| `listDigitalProduct` | 283 699 | roots + metadata CID |
| `finalizeDigitalOrder` | 915 822 | challenge window elapsed |
| `withdrawWithSignature` | 99 037 | EIP-712, relayed |
| `registerIdentity` | 208 975 | 3 public keys |
| `PoseidonT3.insert` | ~700 108 | depth-16 |

Measured end-to-end (real proof, real relayer): review relay **370 350 gas**, stealth withdrawal
**107 418 gas**, Groth16 proving **~0.9 s** in a Web Worker, whole 4-track smoke test **~10–14 s**.

### Bytecode against the EIP-170 24 576-byte limit

| Contract | Deployed bytes | Headroom |
| --- | ---: | ---: |
| `ShadowBazaarCore` | 17 602 | 28 % |
| `PoseidonT3` (library) | 16 458 | 33 % |
| `StealthEscrowVault` | 7 353 | 70 % |
| `ReputationEngine` | 2 573 | 90 % |
| `IncrementalPoseidonTree` | 2 090 | 91 % |
| `Groth16Verifier` | 1 723 | 93 % |
| `FairSwapVerifier` | 62 | inlined library |

> `PoseidonT3` is the reason the contracts build is pinned: without the Yul optimiser it compiles to
> ~29 KB and cannot be deployed at all. `hardhat.config.ts` gives that one file — and the tree that
> links it — a dedicated compilation job, so exactly one deployable artifact exists.

---

## Quick start

```bash
pnpm install

# one command: chain + deploy + zk sync + relayer + vite
pnpm dev:local
```

Then open <http://127.0.0.1:5173> and import one of the deterministic Hardhat accounts into
MetaMask (any of them has 10 000 ETH):

| # | role | address | purpose |
| -: | --- | --- | --- |
| 0 | deployer | `0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266` | deploys the protocol |
| 1 | seller | `0x70997970C51812dc3A010C7d01b50e0d17dc79C8` | lists goods, reveals keys |
| 2 | relayer | `0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC` | pays gas for relayed calls |
| 3 | buyer | `0x90F79bf6EB2c4f870365E785982E1f101E93b906` | buys, reviews, claims bounties |

Want listings without clicking? In a second terminal:

```bash
pnpm seed:demo     # seller identity + 1 physical + 1 honest digital listing
```

Everything is offline by default: the relayer's `/api/ipfs-dev` endpoint is a deterministic
content-addressed store (`local-<sha256>`), so no Pinata account or network access is needed. Set
`VITE_PINATA_JWT` to switch the frontend to real IPFS.

**Supported networks:** Hardhat `31337` (default) and Sepolia `11155111` (`VITE_CHAIN_ID=11155111`,
plus `VITE_RPC_11155111`, `VITE_CORE_ADDRESS`, `VITE_VAULT_ADDRESS`,
`VITE_TREE_ADDRESS`, `VITE_ENGINE_ADDRESS`).

---

## Six-minute walkthrough

The demo uses **two** listings: a physical one (to show E2EE delivery and the anonymous review) and
a deliberately tampered digital one (to show FairSwap catching a fraud). Keep them separate — a
digital order has no shipping address to fill.

| time | do this | what to point at |
| ---: | --- | --- |
| 0:00 | connect **account #1 (seller)**, click **Derive keys**, then **Register identity on-chain** | one signature deterministically derives X25519 + secp256k1; the header strip walks through the four identity states |
| 0:40 | `/sell` → **physical** → publish a 0.5 ETH item | metadata goes to IPFS, the listing is on-chain, the card shows `R 0` and a 100 % collateral pill |
| 1:05 | `/sell` → **digital** → drop a small file, then flip **Simulate Malicious Seller** | the switch rebuilds the ciphertext tree in the worker; `plainRoot` / `encRoot` / `keyHash` / depth appear, and the tampered node is called out |
| 1:35 | switch to **account #3 (buyer)** → open the **physical** item → fill the address → pay | the address is sealed with ECIES *before* upload, the payout goes to a one-time EIP-5564 address, and the review receipt JSON downloads on success |
| 2:30 | `/orders` as seller → **Decrypt shipping address** | the plaintext exists only in the seller's tab; the inspector shows the ECDH parameters and the ciphertext size |
| 3:00 | accept (locks 100 % collateral) → ship → back as buyer, **confirm delivery** | the payout lands on the stealth address; the buyer keeps the receipt for the review |
| 3:30 | `/zk-review` — **no wallet at all** | drop the receipt, write a review, watch the worker prove; the relayer submits it and pays the gas |
| 4:10 | click **Replay attack test** | `NullifierAlreadyUsed`, HTTP 400, zero gas — the pre-flight caught it |
| 4:30 | back to **account #3**, buy the **tampered digital** item (no address form) → switch to seller → **accept** → **Reveal key** | collateral is now 58.41 % because `R = 15` from the review |
| 5:10 | as buyer → **Decrypt & verify bundle** → **Submit fraud proof** | the worker localises the corrupted node, the bounty pays `price + collateral`, reputation drops to 0 and the pill snaps back to 100 % |
| 5:40 | `/stealth-vault` → **Scan announcements** → withdraw to any cold address | view-tag hit rate first, then an offline EIP-712 signature relayed for gas |
| 6:00 | open the **Crypto Inspector** drawer | every payload you just produced, verbatim |

## Repository layout

```
packages/
  shared-crypto/   single source of truth for all off-chain crypto (CJS + TS source)
  circuits/        AnonymousReview.circom + Groth16 setup, artifacts committed
  contracts/       core, vault, engine, Poseidon tree, verifiers, 102 tests
  relayer/         Express service: pre-flight, serial nonce queue, offline IPFS
  frontend/        React 18 + Vite + wagmi/RainbowKit, crypto isolated in a worker
scripts/
  dev-local.mjs    one-command stack
  seed-demo.mjs    demo listings
  e2e-fullstack.mjs four-track smoke test against a real chain
```

---

## Verification

```bash
pnpm -r test                                   # 6 suites
pnpm -r typecheck                              # 5 packages
pnpm --filter @shadow-bazaar/frontend build
pnpm test:e2e                                  # real node + real relayer, 26 assertions
```

Current status: **316 automated tests** (shared-crypto 133, contracts 102, relayer 33,
circuits 25, frontend 23) plus the 26-assertion full-stack E2E.

---

## Security considerations & known trade-offs

**Trust model.** The relayer is untrusted infrastructure. It can censor or reorder, but it cannot
forge: every relayed call is `staticCall`-pre-flighted against the real contract, and the calldata is
bound to a proof or an EIP-712 signature the relayer does not control. The frontend runs entirely in
the browser; the only server-side secret is the relayer's gas wallet.

**Single-party local PoT ceremony.** The Groth16 setup in `packages/circuits/scripts/compile_and_setup.sh`
uses a locally generated powers-of-tau file. That is fine for a course deliverable and for local
demo, but it means whoever ran the setup could, in principle, have retained the toxic waste and forge
proofs. A production deployment must use a multi-party ceremony (or a universal setup) and verify
the transcript; the verification key is committed so a regenerated setup is detectable.

**`encRoot` reuse across listings.** The contract enforces `stock = 1` for digital goods because
`revealDigitalKey` publishes `k` on-chain. It does **not** prevent a seller from creating a second
listing that commits to the *same* `(encRoot, keyHash)` — after the first reveal, that second
listing is decryptable by anyone. Closing this needs a global `encRoot → used` registry; it is a
known gap, documented rather than silently patched.

**Relayer has no authentication.** Anyone can spend the relayer's gas up to the rate limit. That is
inherent to a public gasless relay; mitigations are `MIN_RELAYER_FEE`, per-IP rate limiting, and
(capably) an allow-list or paid channel. `MIN_RELAYER_FEE` defaults to 0 for the local demo.

**In-process nonce queue.** `TxSubmitter` serialises submissions inside one process and tracks the
nonce locally. Two relayer instances against the same wallet will collide. Horizontal scaling needs a
shared nonce authority (or one wallet per instance).

**Review text is public.** The proof hides *who* wrote a review, not *what* it says. The body is on
IPFS and its hash is on-chain; treat it as public speech.

**Session-scoped identity keys.** Derived secrets live in `sessionStorage` so a refresh does not
force another signature. They are wiped when the tab closes, and a "Forget keys" button exists, but
a production build should keep them in a WebCrypto-encrypted vault unlocked by a passphrase.

**Frontend bundle size.** `snarkjs` and `circomlibjs` are large. The prover is isolated in a Web
Worker (`crypto.worker`, ~3 MB, loaded on demand) and the review/listing pages are route-split, which
keeps the initial bundle around 1.1 MB.

**What is *not* hidden.** Order existence, amounts, and timing are public. The protocol hides
*linkage* (who ↔ which order ↔ which review) and delivery details, not the fact that a trade
happened. Traffic analysis on the relayer can correlate submission timing; running your own relayer
removes that.
