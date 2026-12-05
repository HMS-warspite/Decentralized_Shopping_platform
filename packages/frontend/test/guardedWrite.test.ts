/**
 * Guarded write factory.
 *
 * The bug this file exists for: the wrapper was written as
 * `return write({ ...args, connector })` — calling itself after an `await`, which
 * is not a stack overflow but an unbounded microtask chain that allocated promises
 * until the tab died with `Out of Memory`. With the write call injected, the
 * factory can be tested directly.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { WALLET_LOST_MESSAGE, createGuardedWrite } from '@/lib/guardedWrite';

const CONNECTOR = { uid: 'abc123', id: 'injected' } as never;
const HASH = '0x' + 'ab'.repeat(32);

describe('createGuardedWrite', () => {
  it('forwards to the injected writeContract exactly once, with the connector', async () => {
    const writeContract = vi.fn(async (_args: Record<string, unknown>) => HASH as `0x${string}`);
    const write = createGuardedWrite({ ensure: async () => CONNECTOR, writeContract });

    await expect(write({ address: '0x1', functionName: 'acceptPhysicalOrder' })).resolves.toBe(HASH);

    expect(writeContract).toHaveBeenCalledTimes(1);
    expect(writeContract).toHaveBeenCalledWith({
      address: '0x1',
      functionName: 'acceptPhysicalOrder',
      connector: CONNECTOR,
    });
  });

  it('does not recurse: N calls produce exactly N writes', async () => {
    // Self-recursion would make this grow without bound (and hang the test).
    const writeContract = vi.fn(async (_args: Record<string, unknown>) => HASH as `0x${string}`);
    const write = createGuardedWrite({ ensure: async () => CONNECTOR, writeContract });

    for (let i = 0; i < 5; i += 1) await write({ i });

    expect(writeContract).toHaveBeenCalledTimes(5);
    const seen = writeContract.mock.calls.map((call) => call[0].i);
    expect(seen).toEqual([0, 1, 2, 3, 4]);
  });

  it('is a different function from the injected write (no aliasing)', () => {
    const writeContract = vi.fn(async (_args: Record<string, unknown>) => HASH as `0x${string}`);
    const write = createGuardedWrite({ ensure: async () => CONNECTOR, writeContract });

    expect(write).not.toBe(writeContract);
    expect(typeof write).toBe('function');
  });

  it('refuses to write when no live connector can be resolved', async () => {
    const writeContract = vi.fn(async (_args: Record<string, unknown>) => HASH as `0x${string}`);
    const write = createGuardedWrite({ ensure: async () => undefined, writeContract });

    await expect(write({ address: '0x1' })).rejects.toThrow(WALLET_LOST_MESSAGE);
    expect(writeContract).not.toHaveBeenCalled();
  });

  it('propagates ensure() failures without writing', async () => {
    const writeContract = vi.fn(async (_args: Record<string, unknown>) => HASH as `0x${string}`);
    const write = createGuardedWrite({
      ensure: async () => {
        throw new Error('boom');
      },
      writeContract,
    });

    await expect(write({})).rejects.toThrow('boom');
    expect(writeContract).not.toHaveBeenCalled();
  });
});

describe('orders console wiring', () => {
  it('never wraps `write` inside its own definition', () => {
    // Source-level guard: the exact mistake that shipped once.
    const source = readFileSync(
      path.join(process.cwd(), 'src/pages/OrdersConsolePage.tsx'),
      'utf8',
    );

    expect(source).not.toMatch(/const\s+write\s*=\s*useCallback/);
    expect(source).not.toMatch(/return\s+write\s*\(\s*\{\s*\.\.\.args/);
    // Every write must come from the shared guarded hook.
    expect(source).toContain('useGuardedWrite()');
  });
});
