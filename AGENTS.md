# AGENTS.md — ShadowBazaar Protocol Autonomous Development Instructions

> **Audience**: AI Coding Agents (Claude Code, Cursor Agent, Windsurf Cascade, Cline, GitHub Copilot Workspace).
> **Objective**: Build the complete, production-grade **ShadowBazaar** decentralized privacy marketplace strictly adhering to `TECHNICAL_ARCHITECTURE_AND_DEV_GUIDE.md`.

---

## 1. Prime Directives (Non-Negotiable Rules)

1. **NO MOCKS FOR CORE CRYPTOGRAPHY**: You MUST implement all four core blockchain innovations with **real, verifiable cryptographic primitives and on-chain verification**:
   - **Innovation 1**: Real WAD fixed-point $\ln(1+R)$ Reputation-Weighted Dynamic Collateral & Slashing in Solidity.
   - **Innovation 2**: Real Circom 2.1 Groth16 zk-SNARK circuit (`AnonymousReview.circom`) + on-chain `IncrementalPoseidonTree` + `Groth16Verifier.sol` + Untrusted Gasless Express Relayer.
   - **Innovation 3**: Real FairSwap Encrypted Binary Merkle Tree (BMT) chunking, Keccak256 CTR encryption, and $O(\log N)$ on-chain Fraud Proof verification (`FairSwapVerifier.sol`).
   - **Innovation 4**: Real EIP-5564 secp256k1 Stealth Address ECDH derivation, ViewTag scanning, and EIP-712 Gasless Stealth Withdrawal via the Relayer.
2. **ZERO PLATFORM COMMISSION**: Never introduce any platform fee, admin fee collector, or privileged `withdrawAll` backdoor in smart contracts.
3. **PHASE-GATED EXECUTION**: You MUST follow the **Phase 0 → Phase 6** order below. Do NOT proceed to Phase $N+1$ until every command in Phase $N$'s **Verification Gate** passes with zero errors.
4. **SINGLE SOURCE OF TRUTH**: All off-chain cryptographic encoding (Poseidon hashing, FairSwap BMT indexing, X25519 E2EE, EIP-5564 secp256k1 math, EIP-712 typed data) MUST live inside `packages/shared-crypto` and be imported by `contracts` tests, `relayer`, and `frontend`. Never duplicate crypto math across packages.

---

## 2. Strict Engineering Standards & Security Invariants

### 2.1 Smart Contract Invariants (Solidity `^0.8.24`)
- **Checks-Effects-Interactions (CEI)**: Every external ETH transfer MUST follow CEI and be protected by OpenZeppelin `ReentrancyGuard`.
- **Pull-over-Push ONLY**: Never use `.transfer()` or `.send()`. Never push ETH inside `confirmDelivery`, `finalizeDigitalOrder`, or `submitNodeFraudProof`. Always credit `stealthBalances[stealthAddr]` or `pendingWithdrawals[user]`, and let recipients withdraw via `withdraw()` or `withdrawWithSignature()`.
- **Custom Errors**: Use Solidity custom errors (e.g., `error InvalidProof();`, `error NullifierAlreadyUsed();`, `error ChallengeWindowActive();`) instead of long revert strings to optimize Gas.
- **Poseidon Compatibility**: On-chain Poseidon hash MUST use `poseidon-solidity` (T3 for 2 inputs) which matches `circomlib`'s BN254 Poseidon constants. Verify with a cross-language parity test (`circomlibjs` output === Solidity `PoseidonT3.hash([a, b])` output) before writing tree logic!
- **Ring Buffer Roots**: `IncrementalPoseidonTree` MUST store the last `ROOT_HISTORY_SIZE = 30` roots so concurrent order completions never invalidate in-flight ZK proofs.
- **FairSwap Indexing Convention**:
  - Plaintext BMT uses **1-indexed heap layout**: `1` is root, `2*i` is left child, `2*i + 1` is right child, leaves are `[N .. 2N-1]` where $N = 2^d$.
  - Node encryption formula MUST be strictly: `encNode = plainNode ^ keccak256(abi.encodePacked(key, uint256(nodeIndex)))`.
  - Ciphertext Merkle Tree wraps indices `0 .. 2N-1` (where index `0` is `bytes32(0)` padding and index `i` holds `E[i]` for `1 <= i <= 2N-1`). Leaf hashing in `encRoot` uses `keccak256(abi.encodePacked(uint256(index), bytes32(encNode)))` to prevent second-preimage / leaf-swap attacks.

### 2.2 Circom Circuit Invariants (`packages/circuits`)
- Public signal order MUST strictly match `[root, nullifierHash, productId, rating, reviewCidHash]`.
- `pathIndices[i]` MUST be constrained to `{0, 1}` via `pathIndices[i] * (1 - pathIndices[i]) === 0`.
- `rating` MUST be constrained inside the circuit to `1 <= rating <= 5` using `GreaterEqThan(8)` and `LessEqThan(8)`.
- `rating` and `reviewCidHash` MUST be bound into nonlinear (quadratic) constraints so Groth16 proof generation binds them cryptographically; tampering with either signal by the Relayer MUST cause on-chain verification to revert.
- All field inputs derived from `keccak256` (e.g., `reviewCidHash`) MUST be reduced modulo BN254 scalar field `SNARK_SCALAR_FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617n`.

### 2.3 Stealth Address & Relayer Invariants
- Use `@noble/curves/secp256k1` for all elliptic curve point arithmetic (`Point.fromHex`, `.multiply`, `.add`, `.toRawBytes(true)` for 33-byte compressed, `.toRawBytes(false).slice(1)` for 64-byte uncompressed X||Y).
- Ethereum address derivation from uncompressed public key `pub64`: `ethers.getAddress("0x" + ethers.keccak256(pub64).slice(-40))`.
- Stealth private key scalar addition MUST be modulo secp256k1 curve order `N = secp256k1.CURVE.n`: `(pSpend + (h % N)) % N`.
- Relayer MUST execute `.staticCall(...)` on every incoming ZK review or EIP-712 stealth withdrawal before broadcasting a real transaction.

### 2.4 React Frontend Invariants (`packages/frontend`)
- **Web Worker Mandatory**: Never run `snarkjs.groth16.fullProve`, FairSwap encryption/verification, or Stealth event scanning on the main UI thread. Route all heavy crypto through `src/workers/crypto.worker.ts`.
- **Zero-Wallet Anonymous Review**: `/zk-review` MUST work end-to-end WITHOUT connecting MetaMask.
- **IPFS Resilience**: Implement an `ipfsService.ts` adapter supporting both real Pinata JWT upload (when `VITE_PINATA_JWT` is set) and a deterministic local dev storage / Relayer mock IPFS endpoint (`/api/ipfs-dev`) so local E2E testing works smoothly even without API keys.
- **Vite Polyfills**: Configure `vite-plugin-node-polyfills` cleanly for `Buffer` and `crypto` so `@noble/*`, `circomlibjs`, and `snarkjs` bundle without runtime errors.

---

## 3. Phased Autonomous Execution Plan

Execute strictly one phase at a time. Report test outputs after each Verification Gate.

### Phase 0: Workspace & Toolchain Bootstrap
**Tasks**:
1. Initialize pnpm workspace root (`package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json`, `.env.example`, `.gitignore`).
2. Scaffold all five packages: `packages/shared-crypto`, `packages/circuits`, `packages/contracts`, `packages/relayer`, `packages/frontend`.
3. Verify local availability of `node >= 20`, `pnpm`, and `circom >= 2.1` (if `circom` binary is missing on PATH, install or download the prebuilt `circom` binary for the current OS into `packages/circuits/bin/`).

**Verification Gate 0**:
```bash
pnpm install
pnpm -r typecheck
```

---

### Phase 1: Shared Cryptography Library (`packages/shared-crypto`)
**Tasks**:
1. Implement `src/e2ee.ts`: Deterministic key derivation from wallet signature (HKDF-SHA256 → `skEnc`, `pSpend`, `pView`), X25519 + AES-256-GCM encrypt/decrypt JSON payloads.
2. Implement `src/fairswap.ts`:
   - `buildPlaintextBMT(fileBytes: Uint8Array)`: pads to power-of-2 32B chunks, computes 1-indexed BMT.
   - `encryptBMT(plainNodes: Hex[], key: Hex)`: computes `E[1..2N-1]` + outer `encRoot` + `getEncMerkleProof(index)`.
   - `verifyDecryptedBMT(encNodes: Hex[], key: Hex, expectedPlainRoot: Hex)`: decrypts all nodes; returns `{ valid: true, fileBytes }` OR `{ valid: false, fraudType: 'ROOT' | 'NODE', proofPayload }`.
3. Implement `src/stealth.ts`:
   - `generateStealthMetaAddress(pSpend, pView)` → `{ spendingPubKey, viewingPubKey }`.
   - `deriveStealthAddress(spendingPubKey, viewingPubKey)` → `{ stealthAddress, ephemeralPubKey, viewTag }`.
   - `scanAndRecoverStealthKey(pSpend, pView, announcements)` → matched `{ stealthAddress, stealthPrivateKey }[]`.
   - `signStealthWithdrawalEIP712(stealthPrivateKey, domain, payload)` → EIP-712 signature.
4. Implement `src/poseidonTree.ts`: Depth-16 Poseidon Merkle Tree using `circomlibjs` (`buildPoseidon`) supporting `insert`, `getRoot`, `getProof(index)` matching on-chain zero values (`keccak256("shadowbazaar") % SNARK_SCALAR_FIELD`).
5. Implement `src/zkProver.ts`: helper to generate `{ secret, nullifier, commitment, nullifierHash }` and wrap `snarkjs.groth16.fullProve` + Solidity calldata formatting.
6. Write exhaustive Vitest unit tests covering all 5 modules, including simulated FairSwap tampering (corrupting root & corrupting an arbitrary internal node) and Stealth key recovery verification.

**Verification Gate 1**:
```bash
pnpm --filter @shadow-bazaar/shared-crypto test
```
*All crypto tests must pass 100%.*

---

### Phase 2: Circom ZK Circuit & Trusted Setup (`packages/circuits`)
**Tasks**:
1. Create `src/AnonymousReview.circom` exactly following Section 3.3.2 of `TECHNICAL_ARCHITECTURE_AND_DEV_GUIDE.md` (Depth = 16).
2. Create `scripts/compile_and_setup.sh`:
   - Compiles `.circom` to `.r1cs`, `.wasm`, `.sym`.
   - Runs local Powers of Tau (power 14, sufficient for ~10k constraints) + Groth16 Phase 2 setup.
   - Exports `artifacts/AnonymousReview.wasm`, `artifacts/AnonymousReview_final.zkey`, `artifacts/verification_key.json`.
   - Exports Solidity verifier directly to `packages/contracts/contracts/Groth16Verifier.sol` (ensure pragma `^0.8.24`).
   - Copies `.wasm` and `.zkey` to `packages/frontend/public/zk/`.
3. Write `test/AnonymousReview.test.ts` testing:
   - Valid proof generation & verification.
   - Rejection of `rating = 0` and `rating = 6`.
   - Rejection when `rating` or `reviewCidHash` is modified in `publicSignals` after proof generation.
   - Rejection of wrong `nullifierHash` or invalid Merkle path.

**Verification Gate 2**:
```bash
pnpm --filter @shadow-bazaar/circuits build
pnpm --filter @shadow-bazaar/circuits test
```
*Circuit compiles cleanly, `Groth16Verifier.sol` is generated, and all negative/positive proof tests pass.*

---

### Phase 3: Smart Contracts & Full Attack Test Suite (`packages/contracts`)
**Tasks**:
1. Implement `libraries/FixedPointLog.sol` (WAD precision `ln(1+R)` and `calcCollateralBps(uint256 rep)`).
2. Implement `ReputationEngine.sol` (score updates from 1–5 ratings, `slashSeller(seller)`).
3. Implement `IncrementalPoseidonTree.sol` (Depth 16 using `poseidon-solidity/PoseidonT3.sol`, 30-root ring buffer, exact zero-hash initialization matching `shared-crypto/src/poseidonTree.ts`).
4. Implement `FairSwapVerifier.sol` (exact `verifyEncMerkleProof`, `verifyRootFraud`, `verifyNodeFraud` matching `shared-crypto/src/fairswap.ts`).
5. Implement `StealthEscrowVault.sol` (user identity registry, EIP-5564 `Announcement` event, `stealthBalances`, `pendingWithdrawals`, `withdraw()`, and EIP-712 `withdrawWithSignature()`).
6. Implement `ShadowBazaarCore.sol` unifying:
   - Product listing (`listPhysicalProduct`, `listDigitalProduct`, `toggleProductStatus`).
   - Dual-track order creation (`createPhysicalOrder`, `createDigitalOrder`) with stealth address & review commitment attachment.
   - Physical track lifecycle (`acceptPhysicalOrder` locking $d_S(R)$, `markShipped`, `confirmDelivery`, `cancelUnshipped`, `claimDeliveryTimeout`, `triggerMutuallyAssuredSlash`).
   - Digital track lifecycle (`revealDigitalKey`, `submitRootFraudProof`, `submitNodeFraudProof`, `finalizeDigitalOrder`, `cancelUnrevealed`).
   - ZK Anonymous Review submission (`submitAnonymousReview`) verifying Groth16 proof, checking root history & nullifier uniqueness, updating seller reputation in `ReputationEngine`.
7. Write `scripts/deploy.ts` (deploys PoseidonT3, Groth16Verifier, ShadowBazaarCore; writes deployed addresses + ABIs to `packages/shared-crypto/src/deployments.json`).
8. Write all 5 test files listed in Section 7.1 of `TECHNICAL_ARCHITECTURE_AND_DEV_GUIDE.md` + enable `hardhat-gas-reporter`.

**Verification Gate 3**:
```bash
pnpm --filter @shadow-bazaar/contracts compile
pnpm --filter @shadow-bazaar/contracts test
```
*100% of contract tests (including real Groth16 proofs, Poseidon parity, FairSwap fraud proofs, Stealth EIP-712 withdrawals, and reentrancy attacks) must pass with zero failures.*

---

### Phase 4: Untrusted Gasless Relayer (`packages/relayer`)
**Tasks**:
1. Implement Express TypeScript server (`src/index.ts`) with CORS, JSON validation (Zod), rate limiting, and optional local dev IPFS storage endpoint (`/api/ipfs-dev/:cid`).
2. Implement `POST /api/relay/zk-review` with mandatory `.staticCall()` verification before submitting `submitAnonymousReview`.
3. Implement `POST /api/relay/stealth-withdraw` with fee check + mandatory `.staticCall()` verification before submitting `withdrawWithSignature`.
4. Implement a serialized transaction queue (`txSubmitter.ts`) to prevent nonce collisions under concurrent requests.
5. Write integration tests spinning up Hardhat local node + Relayer + submitting real ZK review & Stealth withdrawal via HTTP.

**Verification Gate 4**:
```bash
pnpm --filter @shadow-bazaar/relayer test
```

---

### Phase 5: React Privacy Marketplace Frontend (`packages/frontend`)
**Tasks**:
1. Configure Vite + Tailwind CSS + Wagmi/Viem + RainbowKit (supporting Hardhat Localhost `31337` and Sepolia `11155111`) + `vite-plugin-node-polyfills`.
2. Build `src/workers/crypto.worker.ts` handling:
   - `GENERATE_ZK_PROOF` (SnarkJS Groth16)
   - `BUILD_FAIRSWAP_BUNDLE` & `VERIFY_FAIRSWAP_BUNDLE`
   - `SCAN_STEALTH_ANNOUNCEMENTS`
3. Build `useIdentityKeys` hook: prompts deterministic wallet signature once, derives X25519 & EIP-5564 keys, checks on-chain registration status, offers one-click on-chain registration.
4. Implement all 6 pages with clean, modern dark-mode privacy-first UI:
   - `MarketplacePage`: dual-track badges, live seller reputation $R$ and dynamic collateral % pill.
   - `ListProductPage`: physical form + digital drag-and-drop file encryptor displaying live BMT `plainRoot`, `encRoot`, `keyHash`, and dynamic collateral calculator.
   - `ProductDetailPage`: E2EE shipping address form (for physical), auto-generated stealth address preview, downloadable ZK Review Receipt JSON upon checkout, verified anonymous review feed.
   - `OrdersConsolePage`: seller & buyer tabs, E2EE address decryption viewer, digital key reveal button, automatic FairSwap decryption & download, plus a **"Simulate Malicious Seller (Corrupt BMT Node)"** toggle in dev/demo mode so users can live-demo on-chain FairSwap Fraud Proof slashing in one click!
   - `AnonymousReviewPage`: zero-wallet interface (explicitly displays `Wallet Disconnected • 0 ETH Required`), upload Receipt JSON, select 1–5 stars, watch real-time Groth16 proof generation progress, submit via Relayer, display tx hash and duplicate-submission rejection test.
   - `StealthVaultPage`: scan `Announcement` events with ViewTag hit telemetry, list discovered stealth balances, enter any cold wallet address, sign EIP-712 offline with recovered stealth key, withdraw gaslessly via Relayer.
5. Add the floating **Crypto Inspector Drawer** component displaying real-time cryptographic payloads (proofs, ECDH parameters, collateral formula breakdown).

**Verification Gate 5**:
```bash
pnpm --filter @shadow-bazaar/frontend typecheck
pnpm --filter @shadow-bazaar/frontend build
```
*Production bundle must compile with zero TypeScript or Vite bundling errors.*

---

### Phase 6: Full-Stack E2E Smoke Test & Documentation Polish
**Tasks**:
1. Create a root `scripts/dev-all.sh` (or `concurrently` npm script `pnpm dev:local`) that boots Hardhat local node, deploys contracts, seeds demo products, starts the Relayer, and launches the React dev server.
2. Execute a full end-to-end verification script (`scripts/e2e-flow.ts`) simulating:
   - Seller registration → Dynamic collateral check at $R=0$ (100%).
   - Physical order with E2EE address + Stealth address → Delivery → Gasless ZK 5-star review via Relayer → Verify collateral drops below 100%.
   - Digital order (Honest FairSwap) → Key reveal → Decryption verified → Stealth EIP-712 gasless withdrawal to fresh cold wallet.
   - Digital order (Malicious FairSwap with corrupted internal node) → Buyer submits Fraud Proof → Contract slashes seller collateral & resets $R=0$.
3. Write a crisp root `README.md` with architecture diagram, Quick Start commands, environment variable guide, and Gas Benchmark table generated by Hardhat.

**Verification Gate 6**:
```bash
pnpm run test:all
pnpm run e2e:local
```

---

## 4. Common Pitfalls & Anti-Hallucination Guardrails

1. **Poseidon Zero-Values Mismatch**: `IncrementalPoseidonTree.sol` and `shared-crypto/src/poseidonTree.ts` MUST compute `zeros[0] = BigInt(keccak256(toUtf8Bytes("shadowbazaar"))) % SNARK_SCALAR_FIELD` and `zeros[i] = Poseidon(zeros[i-1], zeros[i-1])`. Never hardcode mismatched Tornado Cash zeros unless identically matched on both sides.
2. **Groth16 `b` Proof Coordinate Swapping**: SnarkJS outputs `proof.pi_b` as `[[x0, x1], [y0, y1]]`, whereas Solidity's `ecPairing` precompile expects `[[x1, x0], [y1, y0]]`! Always use `snarkjs.groth16.exportSolidityCallData(proof, publicSignals)` or explicitly swap inner pairs of `pi_b`.
3. **Ethers v6 Syntax**: Do NOT use deprecated Ethers v5 APIs (`ethers.utils.parseEther`, `ethers.constants.HashZero`, `BigNumber`, `provider.getSigner()` synchronous calls). Use Ethers v6 (`ethers.parseEther`, `ethers.ZeroHash`, native `bigint`, `await provider.getSigner()`).
4. **secp256k1 Uncompressed Key Prefix**: When hashing a secp256k1 public key to derive an Ethereum address, strip the leading `0x04` byte from the 65-byte uncompressed key first (`pubBytes.slice(1)` → 64 bytes → `keccak256` → last 20 bytes).
5. **Solidity Stack Too Deep**: `ShadowBazaarCore.sol` functions with many parameters (e.g., `submitNodeFraudProof`, `submitAnonymousReview`) should group inputs into memory `struct`s and enable `viaIR: true` with `optimizer: { enabled: true, runs: 200 }` in `hardhat.config.ts`.
6. **File Size & FairSwap Gas**: Keep default FairSwap chunk count for demo files cleanly padded to power-of-2 depths `d ∈ [2, 12]` ($4$ to $4096$ leaves). Validate `bmtDepth >= 1 && bmtDepth <= 16` on-chain so fraud proof loops stay bounded and predictable in Gas.

---

## 5. Definition of Done (Final Checklist)

Before declaring the project complete, verify every single box:
- [ ] All 4 innovations work end-to-end with real cryptography (zero mocked verifiers).
- [ ] `pnpm -r test` passes 100% across `shared-crypto`, `circuits`, `contracts`, and `relayer`.
- [ ] `pnpm --filter @shadow-bazaar/frontend build` succeeds cleanly.
- [ ] Relayer rejects tampered ZK ratings and replayed EIP-712 stealth withdrawals via `staticCall`.
- [ ] Anonymous review works in an incognito browser tab with no wallet extension installed.
- [ ] Stealth withdrawal successfully transfers funds from a 0-ETH stealth address to a cold wallet with zero direct on-chain link to the seller's main address.
- [ ] Root `README.md` contains exact one-command local launch steps and real Gas Benchmark numbers.