import { ethers } from 'hardhat';

/**
 * Deployed handles.
 *
 * Contract instances are deliberately typed `any`: this project does not run
 * TypeChain, so `getContractFactory().deploy()` yields a `BaseContract` without
 * per-method types. Runtime behaviour is fully exercised by the test suite; the
 * `any` here only avoids a parallel, hand-maintained interface layer.
 */
export interface ProtocolContext {
  deployer: any;
  seller: any;
  buyer: any;
  relayer: any;
  attacker: any;
  poseidon: any;
  tree: any;
  verifier: any;
  core: any;
  engine: any;
  vault: any;
}

/**
 * Deploys the whole ShadowBazaar stack on the in-process Hardhat network.
 *
 * Order matters: the Poseidon library must exist before the tree (which links
 * it), the verifier before the core, and `setCore` must run after the core so
 * the tree knows who is allowed to insert leaves.
 */
export async function deployProtocol(): Promise<ProtocolContext> {
  const [deployer, seller, buyer, relayer, attacker] = await ethers.getSigners();

  const poseidon = await (await ethers.getContractFactory('PoseidonT3')).deploy();
  await poseidon.waitForDeployment();
  const poseidonAddress = await poseidon.getAddress();

  const tree = await (
    await ethers.getContractFactory('IncrementalPoseidonTree', {
      libraries: { PoseidonT3: poseidonAddress },
    })
  ).deploy();
  await tree.waitForDeployment();

  const verifier = await (await ethers.getContractFactory('Groth16Verifier')).deploy();
  await verifier.waitForDeployment();

  const core = await (
    await ethers.getContractFactory('ShadowBazaarCore')
  ).deploy(await verifier.getAddress(), await tree.getAddress());
  await core.waitForDeployment();

  await (await tree.setCore(await core.getAddress())).wait();

  const engine = await ethers.getContractAt('ReputationEngine', await core.engine());
  const vault = await ethers.getContractAt('StealthEscrowVault', await core.vault());

  return { deployer, seller, buyer, relayer, attacker, poseidon, tree, verifier, core, engine, vault };
}

/** Advance the EVM clock (no extra dependency on hardhat-network-helpers). */
export async function increaseTime(seconds: number): Promise<void> {
  await ethers.provider.send('evm_increaseTime', [seconds]);
  await ethers.provider.send('evm_mine', []);
}

/** Current chain timestamp. */
export async function now(): Promise<number> {
  const block = await ethers.provider.getBlock('latest');
  return block!.timestamp;
}

/**
 * Random BN254 field element, encoded as bytes32.
 *
 * A plain `ethers.randomBytes(32)` is >= SNARK_SCALAR_FIELD roughly 75% of the
 * time, and the core rejects such a commitment up front (it would otherwise
 * only fail at settlement, inside `tree.insert`). 31 bytes is always safe.
 */
export function randomFieldElement(): string {
  return ethers.zeroPadValue(ethers.toBeHex(BigInt(ethers.hexlify(ethers.randomBytes(31)))), 32);
}
