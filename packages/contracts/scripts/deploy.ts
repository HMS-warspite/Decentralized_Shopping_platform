import { ethers, network } from 'hardhat';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

/**
 * Deploys the full ShadowBazaar stack and publishes the addresses + ABIs to
 * `packages/shared-crypto/src/deployments.json` for the relayer and frontend.
 *
 * Deployment order matters:
 *   1. PoseidonT3   — external library, must be linked into the tree
 *   2. Tree         — linked, constructor derives the zero hashes
 *   3. Verifier     — snarkjs-generated, no constructor args
 *   4. Core         — creates ReputationEngine and StealthEscrowVault itself so
 *                     neither needs an admin setter to learn the core address
 *   5. setCore      — one-time wiring of the tree, done by the deployer
 */
async function main(): Promise<void> {
  const [deployer] = await ethers.getSigners();
  const chainId = Number((await ethers.provider.getNetwork()).chainId);

  console.log(`Deploying ShadowBazaar to chain ${chainId} as ${deployer.address}`);

  // --- 1. Poseidon library -------------------------------------------------
  const poseidon = await (await ethers.getContractFactory('PoseidonT3')).deploy();
  await poseidon.waitForDeployment();
  const poseidonAddress = await poseidon.getAddress();
  console.log(`  PoseidonT3           ${poseidonAddress}`);

  // --- 2. Review commitment tree (needs the library linked) ----------------
  const tree = await (
    await ethers.getContractFactory('IncrementalPoseidonTree', {
      libraries: { PoseidonT3: poseidonAddress },
    })
  ).deploy();
  await tree.waitForDeployment();
  const treeAddress = await tree.getAddress();
  console.log(`  IncrementalPoseidonTree ${treeAddress}`);

  // --- 3. Groth16 verifier -------------------------------------------------
  const verifier = await (await ethers.getContractFactory('Groth16Verifier')).deploy();
  await verifier.waitForDeployment();
  const verifierAddress = await verifier.getAddress();
  console.log(`  Groth16Verifier      ${verifierAddress}`);

  // --- 4. Core (creates engine + vault) ------------------------------------
  const core = await (
    await ethers.getContractFactory('ShadowBazaarCore')
  ).deploy(verifierAddress, treeAddress);
  await core.waitForDeployment();
  const coreAddress = await core.getAddress();
  console.log(`  ShadowBazaarCore     ${coreAddress}`);

  const engineAddress = await core.engine();
  const vaultAddress = await core.vault();
  console.log(`  ReputationEngine     ${engineAddress}`);
  console.log(`  StealthEscrowVault   ${vaultAddress}`);

  // --- 5. One-time wiring --------------------------------------------------
  await (await tree.setCore(coreAddress)).wait();
  console.log('  tree.setCore(core)   done');

  // --- 6. Publish for off-chain consumers ----------------------------------
  const coreInterface = (await ethers.getContractFactory('ShadowBazaarCore')).interface;
  const vaultInterface = (await ethers.getContractFactory('StealthEscrowVault')).interface;

  const payload = {
    chainId,
    network: network.name,
    deployedAt: new Date().toISOString(),
    deployer: deployer.address,
    contracts: {
      poseidonT3: poseidonAddress,
      tree: treeAddress,
      verifier: verifierAddress,
      core: coreAddress,
      engine: engineAddress,
      vault: vaultAddress,
    },
    abi: {
      core: JSON.parse(coreInterface.formatJson()),
      vault: JSON.parse(vaultInterface.formatJson()),
    },
  };

  const outPath = resolve(__dirname, '../../shared-crypto/src/deployments.json');
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');

  console.log(`\nDeployment written to ${outPath}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
