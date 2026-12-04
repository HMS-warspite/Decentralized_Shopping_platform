import { HardhatUserConfig } from 'hardhat/config';
import '@nomicfoundation/hardhat-ethers';
import '@nomicfoundation/hardhat-chai-matchers';
import 'hardhat-gas-reporter';
import * as dotenv from 'dotenv';

dotenv.config({ path: '../../.env' });

const DEPLOYER_PRIVATE_KEY = process.env.DEPLOYER_PRIVATE_KEY ?? '';
const SEPOLIA_RPC_URL = process.env.SEPOLIA_RPC_URL ?? '';

/**
 * Compiler settings.
 *
 * `viaIR` is required for our own contracts: `submitAnonymousReview` and
 * `submitNodeFraudProof` take many parameters plus calldata arrays and would
 * otherwise hit "stack too deep" (AGENTS.md section 4.5).
 *
 * The snarkjs-generated verifier is the exception. It is flat, machine-written
 * code containing large inline-assembly pairing blocks; running it through the
 * IR pipeline costs minutes of compile time and buys nothing. It is therefore
 * pinned to the legacy pipeline via `overrides`, which keeps the build in the
 * low-minutes range instead of tens of minutes.
 */
const baseSettings = {
  optimizer: { enabled: true, runs: 200 },
  evmVersion: 'cancun' as const,
};

const config: HardhatUserConfig = {
  solidity: {
    compilers: [
      {
        version: '0.8.24',
        settings: {
          ...baseSettings,
          viaIR: true,
          // The Yul optimiser is what makes `viaIR` take 20+ minutes on this
          // codebase (the core embeds two nested creation codes). Disabling it
          // keeps the IR pipeline — and therefore stack-to-memory — while
          // bringing the build back to seconds. Bytecode is slightly larger
          // but functionally identical.
          optimizer: { enabled: true, runs: 200, details: { yul: false } },
        },
      },
    ],
    overrides: {
      'contracts/Groth16Verifier.sol': {
        version: '0.8.24',
        settings: { ...baseSettings, viaIR: false },
      },
      'contracts/test/FixedPointLogHarness.sol': {
        version: '0.8.24',
        settings: { ...baseSettings, viaIR: false },
      },
      'contracts/test/PoseidonHarness.sol': {
        version: '0.8.24',
        settings: { ...baseSettings, viaIR: false },
      },
      // The tree links PoseidonT3. Hardhat compiles every source in
      // `paths.sources`, so without this override the tree would ALSO be built
      // in the default job (Yul off), dragging PoseidonT3 in at ~29 KB — over
      // EIP-170 — and producing a second, undeployable artifact for the same
      // source name. Pinning the tree to the Yul-optimised job keeps exactly
      // one PoseidonT3 artifact and it is always the deployable one.
      'contracts/IncrementalPoseidonTree.sol': {
        version: '0.8.24',
        settings: {
          ...baseSettings,
          viaIR: false,
          optimizer: { enabled: true, runs: 200, details: { yul: true } },
        },
      },
      // PoseidonT3 is a single giant inline-assembly function. Without the Yul
      // optimiser it balloons past the 24,576-byte EIP-170 limit and cannot be
      // deployed at all, so this one file keeps full Yul optimisation. It is a
      // standalone library with no nested creation code, so it compiles fast.
      'poseidon-solidity/PoseidonT3.sol': {
        version: '0.8.24',
        settings: {
          ...baseSettings,
          viaIR: false,
          optimizer: { enabled: true, runs: 200, details: { yul: true } },
        },
      },
    },
  },
  networks: {
    hardhat: {
      chainId: 31337,
      allowUnlimitedContractSize: false,
    },
    localhost: {
      url: 'http://127.0.0.1:8545',
      chainId: 31337,
    },
    sepolia: {
      url: SEPOLIA_RPC_URL,
      chainId: 11155111,
      accounts: DEPLOYER_PRIVATE_KEY ? [DEPLOYER_PRIVATE_KEY] : [],
    },
  },
  paths: {
    sources: './contracts',
    tests: './test',
    cache: './cache',
    artifacts: './artifacts',
  },
  mocha: {
    // Groth16 proving plus deploying five contracts per suite.
    timeout: 600_000,
  },
  gasReporter: {
    enabled: process.env.REPORT_GAS === 'true',
    currency: 'USD',
    outputFile: 'gas-report.txt',
    noColors: true,
    excludeContracts: ['Groth16Verifier', 'PoseidonT3', 'FixedPointLogHarness'],
  },
};

export default config;
