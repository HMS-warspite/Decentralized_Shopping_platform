/**
 * Ambient declarations for dependencies that ship no TypeScript types.
 * Kept intentionally narrow: only the surface actually used by this package.
 */

declare module 'circomlibjs' {
  export interface PoseidonField {
    toString(value: Uint8Array): string;
    toObject(value: Uint8Array): bigint;
  }

  export interface PoseidonHasher {
    (inputs: readonly bigint[]): Uint8Array;
    F: PoseidonField;
  }

  export function buildPoseidon(): Promise<PoseidonHasher>;
}

declare module 'snarkjs' {
  export namespace groth16 {
    interface Groth16ProofJson {
      pi_a: string[];
      pi_b: string[][];
      pi_c: string[];
      protocol?: string;
      curve?: string;
    }

    interface FullProveResult {
      proof: Groth16ProofJson;
      publicSignals: string[];
    }

    function fullProve(
      input: Record<string, unknown>,
      wasmFile: string,
      zkeyFile: string,
    ): Promise<FullProveResult>;

    function verify(
      verificationKey: unknown,
      publicSignals: string[],
      proof: Groth16ProofJson,
    ): Promise<boolean>;

    function exportSolidityCallData(
      proof: Groth16ProofJson,
      publicSignals: string[],
    ): Promise<string>;
  }
}
