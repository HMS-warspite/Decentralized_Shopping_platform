/**
 * Identity keys: one EIP-191 signature -> X25519 + EIP-5564 key material.
 *
 * The signature is deterministic (RFC 6979), so the same wallet always produces
 * the same keys — that is what makes the "restore on another device" story work
 * without any server-side secret. The derivation salt also binds the keys to
 * `(domain, chainId, address)`, so a signature harvested elsewhere is useless.
 */

// Deep imports on purpose: the package index re-exports the Poseidon tree,
// which drags circomlibjs into the always-loaded header bundle.
import { buildIdentityMessage, deriveIdentityKeys, type IdentityKeys } from '@shadow-bazaar/shared-crypto/e2ee';
import {
  generateStealthMetaAddress,
  type StealthMetaAddress,
} from '@shadow-bazaar/shared-crypto/stealth';
import { useCallback, useMemo, useState } from 'react';
import { useAccount, useReadContract, useSignMessage, useSwitchChain, useWriteContract } from 'wagmi';

import { publicClient, TARGET_CHAIN_ID } from '@/config/chain';
import { VAULT_ABI, VAULT_ADDRESS } from '@/config/contracts';
import { useWalletReady } from '@/hooks/useWalletReady';
import { pushInspection } from '@/store/inspector';
import { useIdentityStore } from '@/store/identity';

export interface UseIdentityKeys {
  /** True when a wallet is connected. */
  isConnected: boolean;
  address?: `0x${string}`;
  /** Keys valid for the current (address, chainId) pair. */
  keys?: IdentityKeys;
  /** Stealth meta-address derived from the keys, if available. */
  meta?: StealthMetaAddress;
  /** True while the wallet is asking for the signature. */
  isDeriving: boolean;
  /** True when the keys belong to a different account/chain. */
  needsDerivation: boolean;
  /** Signature error, if the user rejected. */
  error?: string;
  derive: () => Promise<IdentityKeys | undefined>;
  forget: () => void;
  /** On-chain registry state. */
  registered: boolean;
  isRegisteredLoading: boolean;
  register: () => Promise<`0x${string}` | undefined>;
  isRegistering: boolean;
  /** Wallet is connected to a chain other than the configured target. */
  isWrongNetwork: boolean;
  switchNetwork: () => void;
}

export function useIdentityKeys(): UseIdentityKeys {
  const { address, chainId, isConnected } = useAccount();
  const { signMessageAsync } = useSignMessage();
  const { switchChain } = useSwitchChain();
  const { writeContractAsync } = useWriteContract();

  const stored = useIdentityStore();
  const wallet = useWalletReady();
  const [isDeriving, setIsDeriving] = useState(false);
  const [isRegistering, setIsRegistering] = useState(false);
  const [error, setError] = useState<string | undefined>();

  const effectiveChainId = chainId ?? TARGET_CHAIN_ID;

  // Keys are only valid for the exact (address, chain) pair they were derived
  // for — a stale set from another account must never be reused.
  const keys = useMemo(() => {
    if (!stored.keys || !address) return undefined;
    if (stored.owner?.toLowerCase() !== address.toLowerCase()) return undefined;
    if (stored.chainId !== effectiveChainId) return undefined;
    return stored.keys;
  }, [stored.keys, stored.owner, stored.chainId, address, effectiveChainId]);

  const meta = useMemo(() => {
    if (!keys) return undefined;
    return generateStealthMetaAddress(keys.pSpend, keys.pView);
  }, [keys]);

  const derive = useCallback(async (): Promise<IdentityKeys | undefined> => {
    if (!address) {
      setError('connect a wallet first');
      return undefined;
    }

    // A stale connector throws `getChainId is not a function` deep inside wagmi;
    // resolve a live one first and pass it explicitly.
    const connector = await wallet.ensure();
    if (!connector) {
      setError('钱包连接状态已失效，请重新点击右上角 Connect Wallet');
      return undefined;
    }

    setIsDeriving(true);
    setError(undefined);
    try {
      const message = buildIdentityMessage(effectiveChainId, address);
      const signature = await signMessageAsync({ message, connector });
      const derived = deriveIdentityKeys(signature, effectiveChainId, address);

      stored.setKeys(address, effectiveChainId, derived);
      pushInspection('ecies', 'Identity keys derived', {
        domain: 'EIP-191 personal_sign',
        message,
        signature,
        chainId: effectiveChainId,
        address,
        // The secret scalars are shown truncated: enough to verify determinism,
        // not enough to leak them into a screenshot.
        skEnc: `${derived.skEnc.slice(0, 14)}…`,
        encryptionPubKey: derived.encryptionPubKey,
        pSpend: `${derived.pSpend.slice(0, 14)}…`,
        pView: `${derived.pView.slice(0, 14)}…`,
        spendingPubKey: derived.spendingPubKey,
        viewingPubKey: derived.viewingPubKey,
        hkdf: 'HKDF-SHA256(sig, salt=keccak256(message), info=shadowbazaar/v1/…)',
      });
      return derived;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'signature rejected');
      return undefined;
    } finally {
      setIsDeriving(false);
    }
  }, [address, effectiveChainId, signMessageAsync, stored, wallet]);

  const { data: registeredData, isLoading: isRegisteredLoading, refetch } = useReadContract({
    address: VAULT_ADDRESS,
    abi: VAULT_ABI,
    functionName: 'isRegistered',
    args: address ? [address] : undefined,
    query: { enabled: Boolean(address), refetchInterval: 8_000 },
  });

  const register = useCallback(async (): Promise<`0x${string}` | undefined> => {
    if (!keys || !address) {
      setError('derive your identity keys first');
      return undefined;
    }
    // Double-clicking would send a second transaction that reverts with
    // AlreadyRegistered; the guard is the cheap half of the fix.
    if (isRegistering) return undefined;

    const connector = await wallet.ensure();
    if (!connector) {
      setError('钱包连接状态已失效，请重新点击右上角 Connect Wallet');
      return undefined;
    }

    setIsRegistering(true);
    setError(undefined);
    try {
      const hash = await writeContractAsync({
        address: VAULT_ADDRESS,
        abi: VAULT_ABI,
        functionName: 'registerIdentity',
        args: [keys.encryptionPubKey as `0x${string}`, keys.spendingPubKey as `0x${string}`, keys.viewingPubKey as `0x${string}`],
        connector,
      });
      pushInspection('note', 'Identity registration submitted', {
        txHash: hash,
        encryptionPubKey: keys.encryptionPubKey,
        spendingPubKey: keys.spendingPubKey,
        viewingPubKey: keys.viewingPubKey,
      });

      // Wait for the receipt before refetching: on Sepolia the read can land on a
      // node that has not seen the transaction yet, leaving the UI stuck on
      // "not registered" and inviting a second (reverting) attempt.
      await publicClient.waitForTransactionReceipt({ hash });
      await refetch();
      return hash;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'registration failed');
      return undefined;
    } finally {
      setIsRegistering(false);
    }
  }, [address, isRegistering, keys, refetch, wallet, writeContractAsync]);

  return {
    isConnected,
    address,
    keys,
    meta,
    isDeriving,
    needsDerivation: Boolean(address) && !keys,
    error,
    derive,
    forget: () => {
      stored.forget();
      setError(undefined);
    },
    registered: Boolean(registeredData),
    isRegisteredLoading,
    register,
    isRegistering,
    isWrongNetwork: Boolean(chainId) && chainId !== TARGET_CHAIN_ID,
    switchNetwork: () => switchChain({ chainId: TARGET_CHAIN_ID }),
  };
}
