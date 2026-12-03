import type { CSSProperties } from 'react';
import { SHARED_CRYPTO_VERSION, SNARK_SCALAR_FIELD, TREE_DEPTH } from '@shadow-bazaar/shared-crypto';

const inline: CSSProperties = {
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
  fontSize: 13,
  lineHeight: 1.7,
};

/**
 * Phase 0 bootstrap shell. Phase 5 replaces this with the full routed app
 * (Marketplace, Product Detail, List Product, Orders Console, Anonymous Review,
 * Stealth Vault) plus the Crypto Inspector drawer.
 */
export function App() {
  return (
    <main
      style={{
        minHeight: '100vh',
        margin: 0,
        padding: '48px 32px',
        background: '#0b0d12',
        color: '#e6e9ef',
      }}
    >
      <h1 style={{ margin: 0, fontSize: 26, letterSpacing: '-0.02em' }}>ShadowBazaar Protocol</h1>
      <p style={{ color: '#8b93a7', maxWidth: 620 }}>
        Phase 0 — workspace and toolchain bootstrap complete. UI, hooks and the crypto worker are
        implemented in Phase 5.
      </p>
      <pre style={inline}>
        {`shared-crypto v${SHARED_CRYPTO_VERSION}
tree depth        ${TREE_DEPTH}
snark scalar      ${SNARK_SCALAR_FIELD.toString().slice(0, 24)}…`}
      </pre>
    </main>
  );
}
