import { describe, expect, it, jest } from '@jest/globals';
import { promises as fs } from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { Address, encodeAbiParameters, Hex } from 'viem';
import {
  addressMappingSlot,
  arrayDataSlot,
  collectMappingKeys,
  ContractCfg,
  resolveSlot,
  SlotCfg,
  SimulationInProgressError,
  StateDiffClient,
} from '../state-diff';
import { isAbortError } from '../abort';
import type { RunCommandResult } from '../subprocess';
import { waitForFile } from './process-helpers';
import { startJsonRpcServer } from './http-helpers';

const slot = (n: number): Hex => `0x${n.toString(16).padStart(64, '0')}` as Hex;

const offsetSlot = (base: Hex, i: number): Hex =>
  `0x${(BigInt(base) + BigInt(i)).toString(16).padStart(64, '0')}` as Hex;

const cfg = (summary: string, extra: Partial<SlotCfg> = {}): SlotCfg => ({
  summary,
  overrideMeaning: '',
  allowDifference: false,
  allowOverrideDifference: false,
  ...extra,
});

const APPROVED_HASHES_SLOT = slot(8);

const safe: ContractCfg = {
  name: 'Proxy Admin Owner - Zeronet',
  slots: {
    [slot(5)]: cfg('Increments the nonce'),
    [APPROVED_HASHES_SLOT]: cfg('Sets an approval for this transaction'),
  },
};

const protocolVersions: ContractCfg = {
  name: 'ProtocolVersions - Zeronet',
  slots: {
    [slot(1)]: cfg('Updates the number of registered upgrades (_timestamps length).', {
      elements: {
        label: '_timestamps',
        summary: 'L2 activation timestamps for these upgrade ids.',
        perSlot: 4,
        maxSlots: 32,
      },
    }),
    [slot(2)]: cfg('Updates the length of the schedule commitment hash chain.', {
      elements: {
        label: '_upgradeScheduleId',
        summary: 'schedule commitment hash-chain link.',
        maxSlots: 128,
      },
    }),
  },
};

// Verified against the Cobalt upgrade validation file for Zeronet: `cast keccak` of
// `abi.encode(uint256(1))` and `abi.encode(uint256(2))`.
const TIMESTAMPS_BASE = '0xb10e2d527612073b26eecdfd717e6a320cf44b4afac2b0732d9fcbe2b7fa0cf6';
const SCHEDULE_ID_BASE = '0x405787fa12a823e0f2b7631cc41b3ba8828b3321ca811111fa75cd3aa3bb5ace';

describe('slot derivation helpers', () => {
  it('matches the array data slots Solidity uses', () => {
    expect(arrayDataSlot(slot(1))).toBe(TIMESTAMPS_BASE);
    expect(arrayDataSlot(slot(2))).toBe(SCHEDULE_ID_BASE);
  });

  it('matches the mapping slot Solidity uses for an address key', () => {
    // From the Cobalt base-signer validation file: the msg.sender approval override on the
    // CB Signer Safe is keccak256(abi.encode(safeTxHash, keccak256(abi.encode(sender, 8)))).
    expect(
      addressMappingSlot('0x2c1475476B586d66a85bC65A5aB396BBbAa4f3aD', APPROVED_HASHES_SLOT)
    ).toBe('0x960f4db936d2c46564d4489ec93daed037344f5653edc02f872d6d03a8e6fb9d');
  });
});

describe('resolveSlot', () => {
  it('returns a directly declared slot', () => {
    expect(resolveSlot(safe, slot(5), new Map()).summary).toBe('Increments the nonce');
  });

  it('walks recorded mapping preimages to the declared base slot', () => {
    const derived = '0xabc0000000000000000000000000000000000000000000000000000000000000' as Hex;
    const parentMap = new Map<Hex, Hex>([[derived, APPROVED_HASHES_SLOT]]);

    expect(resolveSlot(safe, derived, parentMap).summary).toBe(
      'Sets an approval for this transaction'
    );
  });

  it('derives the nested mapping hop Foundry does not record', () => {
    // A Safe's approvedHashes[owner][hash] is two levels deep, but only the fully derived slot
    // is accessed, so Foundry records that slot's parent and nothing links it back to slot 8.
    const owner: Address = '0x2c1475476B586d66a85bC65A5aB396BBbAa4f3aD';
    const intermediate = addressMappingSlot(owner, APPROVED_HASHES_SLOT);
    const derived = '0x22d07ae145e29a1354330c3907e8569a367528393f8a5a0438bc67b7b9c15f52' as Hex;
    const parentMap = new Map<Hex, Hex>([[derived, intermediate]]);

    expect(resolveSlot(safe, derived, parentMap).summary).toBe('<<Summary>>');
    expect(resolveSlot(safe, derived, parentMap, { mappingKeys: [owner] }).summary).toBe(
      'Sets an approval for this transaction'
    );
  });

  it('labels an unpacked array element with its index', () => {
    const first = offsetSlot(SCHEDULE_ID_BASE, 1);
    const last = offsetSlot(SCHEDULE_ID_BASE, 13);

    expect(resolveSlot(protocolVersions, first, new Map()).summary).toBe(
      '_upgradeScheduleId[1]: schedule commitment hash-chain link.'
    );
    expect(resolveSlot(protocolVersions, last, new Map()).summary).toBe(
      '_upgradeScheduleId[13]: schedule commitment hash-chain link.'
    );
  });

  it('labels a packed array element with the index range it holds', () => {
    expect(resolveSlot(protocolVersions, offsetSlot(TIMESTAMPS_BASE, 1), new Map()).summary).toBe(
      '_timestamps[4..7]: L2 activation timestamps for these upgrade ids.'
    );
  });

  it('clamps the final packed slot to the declared array length', () => {
    // 13 entries packed four per slot leaves only index 12 in the fourth slot.
    const slotValues = new Map<Hex, Hex>([[slot(1), slot(13)]]);

    expect(
      resolveSlot(protocolVersions, offsetSlot(TIMESTAMPS_BASE, 3), new Map(), { slotValues })
        .summary
    ).toBe('_timestamps[12]: L2 activation timestamps for these upgrade ids.');
  });

  it('ignores an element slot past the declared array length', () => {
    const slotValues = new Map<Hex, Hex>([[slot(2), slot(3)]]);

    expect(
      resolveSlot(protocolVersions, offsetSlot(SCHEDULE_ID_BASE, 7), new Map(), { slotValues })
        .summary
    ).toBe('<<Summary>>');
  });

  it('ignores an element slot beyond maxSlots', () => {
    expect(resolveSlot(protocolVersions, offsetSlot(TIMESTAMPS_BASE, 32), new Map()).summary).toBe(
      '<<Summary>>'
    );
  });

  it('falls back to placeholders without allowing a difference', () => {
    const unknown = resolveSlot(safe, slot(99), new Map());

    expect(unknown.summary).toBe('<<Summary>>');
    expect(unknown.overrideMeaning).toBe('<<OverrideMeaning>>');
    expect(unknown.allowDifference).toBe(false);
    expect(unknown.allowOverrideDifference).toBe(false);
  });

  it('terminates when preimages describe a cycle', () => {
    const a = slot(101);
    const b = slot(102);
    const parentMap = new Map<Hex, Hex>([
      [a, b],
      [b, a],
    ]);

    expect(resolveSlot(safe, a, parentMap).summary).toBe('<<Summary>>');
  });

  it('does not report an array element as allowing a difference by default', () => {
    expect(
      resolveSlot(protocolVersions, offsetSlot(SCHEDULE_ID_BASE, 1), new Map()).allowDifference
    ).toBe(false);
  });
});

describe('state diff descriptions', () => {
  it('uses unchanged array lengths observed during the simulation', () => {
    const address = '0x0000000000000000000000000000000000000001';
    const client = new StateDiffClient();
    const diffs = Array.from(
      client['buildDiffsMap']([
        {
          reverted: false,
          storageAccesses: [
            {
              account: address,
              slot: slot(1),
              isWrite: false,
              previousValue: slot(13),
              newValue: slot(13),
              reverted: false,
            },
            {
              account: address,
              slot: offsetSlot(TIMESTAMPS_BASE, 3),
              isWrite: true,
              previousValue: slot(0),
              newValue: slot(1),
              reverted: false,
            },
          ],
        },
      ]).values()
    );

    const [stateChange] = client['convertDiffsToJSON'](
      { contracts: { '1': { [address]: protocolVersions } } },
      '1',
      diffs,
      new Map()
    );

    expect(stateChange.changes[0].description).toBe(
      '_timestamps[12]: L2 activation timestamps for these upgrade ids.'
    );
  });
});

describe('collectMappingKeys', () => {
  it('collects the sender, target, diff and override addresses', () => {
    const keys = collectMappingKeys(
      {
        from: '0x2c1475476B586d66a85bC65A5aB396BBbAa4f3aD',
        to: '0x3d59999977e0896ee1f8783bB8251DF16fb483E9',
        stateOverrides: [
          {
            contractAddress: '0xc4c0ad998b5dfa4cf4b298970f21b9015a5ee7ba',
            overrides: [],
          },
        ],
      },
      [{ address: '0x856611ed7e07d83243b15e93f6321f2df6865852' }]
    );

    expect(keys).toEqual([
      '0x2c1475476B586d66a85bC65A5aB396BBbAa4f3aD',
      '0x3d59999977e0896ee1f8783bB8251DF16fb483E9',
      '0x856611eD7E07D83243b15E93f6321f2df6865852',
      '0xC4c0aD998B5DfA4CF4B298970F21b9015a5eE7bA',
    ]);
  });

  it('de-duplicates addresses that appear in several roles', () => {
    const repeated: Address = '0x856611eD7E07D83243b15E93f6321f2df6865852';
    const keys = collectMappingKeys({ from: repeated, to: repeated, stateOverrides: [] }, [
      { address: repeated.toLowerCase() },
    ]);

    expect(keys).toEqual([repeated]);
  });
});

describe('reverted access filtering', () => {
  const address = '0x0000000000000000000000000000000000000001';
  const otherAddress = '0x0000000000000000000000000000000000000002';

  it('skips reverted account and storage accesses in buildDiffsMap without polluting slotValues', () => {
    const client = new StateDiffClient();
    const diffs = client['buildDiffsMap']([
      {
        reverted: false,
        storageAccesses: [
          {
            account: address,
            slot: slot(1),
            isWrite: false,
            previousValue: slot(13),
            newValue: slot(13),
            reverted: false,
          },
          {
            account: address,
            slot: offsetSlot(TIMESTAMPS_BASE, 3),
            isWrite: true,
            previousValue: slot(0),
            newValue: slot(1),
            reverted: false,
          },
          {
            account: address,
            slot: slot(1),
            isWrite: true,
            previousValue: slot(13),
            newValue: slot(99),
            reverted: true,
          },
          {
            account: address,
            slot: slot(5),
            isWrite: true,
            previousValue: slot(0),
            newValue: slot(42),
            reverted: true,
          },
        ],
      },
      {
        reverted: true,
        storageAccesses: [
          {
            account: address,
            slot: slot(1),
            isWrite: true,
            previousValue: slot(13),
            newValue: slot(200),
            reverted: false,
          },
          {
            account: otherAddress,
            slot: slot(7),
            isWrite: true,
            previousValue: slot(0),
            newValue: slot(9),
            reverted: false,
          },
        ],
      },
    ]);

    expect(Array.from(diffs.keys())).toEqual([address]);
    const accountDiff = diffs.get(address);
    expect(Array.from(accountDiff!.storageDiffs.keys())).toEqual([offsetSlot(TIMESTAMPS_BASE, 3)]);
    expect(accountDiff!.slotValues.get(slot(1))).toBe(slot(13));
  });

  it('skips reverted account accesses in extractBalanceChanges', () => {
    const client = new StateDiffClient();
    const changes = client['extractBalanceChanges']({ contracts: {} }, '1', [
      {
        account: address,
        kind: 0,
        oldBalance: BigInt(100),
        newBalance: BigInt(150),
        reverted: false,
      },
      {
        account: address,
        kind: 0,
        oldBalance: BigInt(150),
        newBalance: BigInt(0),
        reverted: true,
      },
      {
        account: otherAddress,
        kind: 0,
        oldBalance: BigInt(500),
        newBalance: BigInt(1000),
        reverted: true,
      },
    ]);

    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      address: '0x0000000000000000000000000000000000000001',
      before: slot(100),
      after: slot(150),
    });
  });
});

describe('getDomainAndMessageHashes', () => {
  const client = new StateDiffClient();
  const domain = 'a1'.repeat(32);
  const message = 'B2'.repeat(32);

  it('parses a valid 0x1901-prefixed EIP-712 payload', () => {
    expect(client['getDomainAndMessageHashes'](`  0x1901${domain}${message}\n`)).toEqual({
      domainHash: `0x${domain}`,
      messageHash: `0x${message}`,
    });
  });

  it.each([
    ['wrong version byte', `0x1900${domain}${message}`, /0x1901/],
    ['arbitrary 0x prefix', `0xdead${domain}${message}`, /0x1901/],
    ['missing 0x1901 prefix', `0x${domain}${message}`, /0x1901/],
    ['missing 0x', `1901${domain}${message}`, /0x1901/],
    ['too short', `0x1901${domain}${'b'.repeat(62)}`, /got 126 chars/],
    ['too long', `0x1901${domain}${message}00`, /got 130 chars/],
    ['non-hex characters', `0x1901${'g'.repeat(128)}`, /non-hex/],
    ['embedded whitespace', `0x1901${domain} ${message.slice(1)}`, /non-hex/],
  ])('rejects malformed dataToSign (%s)', (_label, input, pattern) => {
    expect(() => client['getDomainAndMessageHashes'](input)).toThrow(pattern);
  });
});

describe('StateDiffClient.simulate locking, containment, and cleanup', () => {
  const spyRunCommand = (client: StateDiffClient) =>
    jest.spyOn(client as unknown as { runCommand: () => Promise<RunCommandResult> }, 'runCommand');

  const mockResult = (overrides: Partial<RunCommandResult> = {}): RunCommandResult => ({
    stdout: '',
    stderr: '',
    stdoutTruncated: false,
    stderrTruncated: false,
    code: 1,
    signal: null,
    ...overrides,
  });

  it('rejects symlinks whose resolved target escapes allowedDir', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'state-diff-symlink-'));
    const allowedDir = path.join(tmpRoot, 'allowed');
    const outsideDir = path.join(tmpRoot, 'outside');
    const escapeLink = path.join(allowedDir, 'escape');
    await fs.mkdir(allowedDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.symlink(outsideDir, escapeLink);

    const client = new StateDiffClient(0, allowedDir);
    try {
      await expect(
        client.simulate('http://127.0.0.1:8545', ['forge', 'script', 'A'], escapeLink)
      ).rejects.toThrow(/Path traversal detected/);
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('rejects overlapping simulations on the same resolved workdir and symlink without leaking paths', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'state-diff-lock-'));
    const evmDir = path.join(tmpRoot, 'evm');
    const otherDir = path.join(tmpRoot, 'other-evm');
    const symlinkDir = path.join(tmpRoot, 'evm-link');
    await fs.mkdir(evmDir, { recursive: true });
    await fs.mkdir(otherDir, { recursive: true });
    await fs.symlink(evmDir, symlinkDir);

    let markEntered!: () => void;
    const firstEntered = new Promise<void>(resolve => {
      markEntered = resolve;
    });
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>(resolve => {
      releaseFirst = resolve;
    });

    const clientA = new StateDiffClient(0, tmpRoot);
    const clientB = new StateDiffClient(0, tmpRoot);
    const spyA = spyRunCommand(clientA).mockImplementation(async () => {
      markEntered();
      await firstBlocked;
      return mockResult({ stderr: 'boom' });
    });
    const spyB = spyRunCommand(clientB).mockResolvedValue(mockResult({ stderr: 'boom' }));

    try {
      const firstRun = clientA.simulate('http://127.0.0.1:8545', ['forge', 'script', 'A'], evmDir);
      await firstEntered;

      let caught: unknown;
      try {
        await clientB.simulate('http://127.0.0.1:8545', ['forge', 'script', 'B'], evmDir);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(SimulationInProgressError);
      expect((caught as Error).message).not.toContain(tmpRoot);
      const crossRealmError = Object.assign(new Error('in progress'), {
        [Symbol.for('task-signing-tool.SimulationInProgressError')]: true,
      });
      expect(crossRealmError).toBeInstanceOf(SimulationInProgressError);

      await expect(
        clientB.simulate('http://127.0.0.1:8545', ['forge', 'script', 'B'], symlinkDir)
      ).rejects.toBeInstanceOf(SimulationInProgressError);

      // Distinct workdir is not blocked.
      await expect(
        clientB.simulate('http://127.0.0.1:8545', ['forge', 'script', 'C'], otherDir)
      ).rejects.toThrow(/exit code 1/);

      releaseFirst();
      await expect(firstRun).rejects.toThrow(/exit code 1/);

      // Lock is released, so a subsequent run enters cleanly.
      await expect(
        clientB.simulate('http://127.0.0.1:8545', ['forge', 'script', 'B'], evmDir)
      ).rejects.toThrow(/exit code 1/);
      expect(spyA).toHaveBeenCalledTimes(1);
      expect(spyB).toHaveBeenCalledTimes(2);
    } finally {
      spyA.mockRestore();
      spyB.mockRestore();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('reports signal termination clearly when forge is killed by a signal', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'state-diff-signal-'));
    const evmDir = path.join(tmpRoot, 'evm');
    await fs.mkdir(evmDir, { recursive: true });
    const client = new StateDiffClient(0, tmpRoot);
    const spy = spyRunCommand(client).mockResolvedValue(
      mockResult({ stderr: 'interrupted', code: null, signal: 'SIGTERM' })
    );

    try {
      await expect(
        client.simulate('http://127.0.0.1:8545', ['forge', 'script', 'A'], evmDir)
      ).rejects.toThrow(/terminated by signal SIGTERM/);
    } finally {
      spy.mockRestore();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('truncates oversized stdout and stderr on non-zero forge exit', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'state-diff-truncate-'));
    const evmDir = path.join(tmpRoot, 'evm');
    await fs.mkdir(evmDir, { recursive: true });
    const client = new StateDiffClient(0, tmpRoot);
    const spy = spyRunCommand(client).mockResolvedValue(
      mockResult({
        stdout: `${'a'.repeat(3000)}STDOUT_TAIL`,
        stderr: `${'b'.repeat(3000)}STDERR_TAIL`,
      })
    );

    try {
      let caught: unknown;
      try {
        await client.simulate('http://127.0.0.1:8545', ['forge', 'script', 'A'], evmDir);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      const message = (caught as Error).message;
      expect(message).toContain('Stdout: ...');
      expect(message).toContain('STDOUT_TAIL');
      expect(message).toContain('Stderr: ...');
      expect(message).toContain('STDERR_TAIL');
      expect(message.length).toBeLessThan(4500);
    } finally {
      spy.mockRestore();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('warns when forge stdout was truncated past the buffer limit', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'state-diff-stdout-trunc-'));
    const evmDir = path.join(tmpRoot, 'evm');
    await fs.mkdir(evmDir, { recursive: true });
    const client = new StateDiffClient(0, tmpRoot);
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const controller = new AbortController();
    const spy = spyRunCommand(client).mockImplementation(async () => {
      controller.abort();
      return mockResult({ stdout: 'tail', stdoutTruncated: true, code: 0 });
    });

    try {
      await expect(
        client.simulate('http://127.0.0.1:8545', ['forge', 'script', 'A'], evmDir, {
          signal: controller.signal,
        })
      ).rejects.toThrow(/was aborted/);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('forge stdout exceeded buffer'));
    } finally {
      spy.mockRestore();
      warnSpy.mockRestore();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('clears stale stateDiff.json before spawn, removes it on failure, and preserves primary errors', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'state-diff-cleanup-'));
    const evmDir = path.join(tmpRoot, 'evm');
    await fs.mkdir(evmDir, { recursive: true });
    const stateDiffFile = path.join(evmDir, 'stateDiff.json');
    const client = new StateDiffClient(0, tmpRoot);
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const spy = spyRunCommand(client).mockImplementation(async () => {
      await expect(fs.access(stateDiffFile)).rejects.toThrow();
      await fs.writeFile(stateDiffFile, '{"stale":true}');
      return mockResult({ stderr: 'boom' });
    });

    try {
      await fs.writeFile(stateDiffFile, '{"old":true}');
      await expect(
        client.simulate('http://127.0.0.1:8545', ['forge', 'script', 'A'], evmDir)
      ).rejects.toThrow(/exit code 1/);
      await expect(fs.access(stateDiffFile)).rejects.toThrow();

      // If cleanup fails after a primary error, the original simulation error is not masked.
      spy.mockImplementationOnce(async () => {
        await fs.mkdir(stateDiffFile); // Causes unlink in catch to fail with EISDIR/EPERM.
        return mockResult({ stderr: 'primary-boom' });
      });
      await expect(
        client.simulate('http://127.0.0.1:8545', ['forge', 'script', 'A'], evmDir)
      ).rejects.toThrow(/primary-boom/);
      expect(warnSpy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
      warnSpy.mockRestore();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('aborts an in-flight simulation via AbortSignal, cleans up stateDiff.json, and releases the lock', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'state-diff-abort-'));
    const evmDir = path.join(tmpRoot, 'evm');
    await fs.mkdir(evmDir, { recursive: true });
    const stateDiffFile = path.join(evmDir, 'stateDiff.json');
    const binDir = path.join(tmpRoot, 'bin');
    const fakeForgePath = path.join(binDir, 'forge');
    const readyFile = path.join(tmpRoot, 'ready');
    const originalPath = process.env.PATH ?? '';
    await fs.mkdir(binDir, { recursive: true });
    await fs.writeFile(
      fakeForgePath,
      '#!/bin/sh\nprintf "{}" > stateDiff.json\n: > "$3.tmp"\nmv "$3.tmp" "$3"\nsleep 60\n',
      { mode: 0o755 }
    );
    const controller = new AbortController();
    const client = new StateDiffClient(0, tmpRoot);

    try {
      process.env.PATH = `${binDir}${path.delimiter}${originalPath}`;
      const runPromise = client.simulate(
        'http://127.0.0.1:8545',
        ['forge', 'script', 'Test', readyFile],
        evmDir,
        { signal: controller.signal }
      );
      void runPromise.catch(() => {});

      await waitForFile(readyFile);
      await expect(fs.access(stateDiffFile)).resolves.toBeUndefined();

      controller.abort();
      await expect(runPromise).rejects.toThrow(/was aborted/);
      await expect(fs.access(stateDiffFile)).rejects.toThrow();

      // Lock is released immediately after abort, so a follow-up simulation can enter.
      const spy = spyRunCommand(client).mockResolvedValueOnce(
        mockResult({ stderr: 'after-abort' })
      );
      try {
        await expect(
          client.simulate('http://127.0.0.1:8545', ['forge', 'script', 'B'], evmDir)
        ).rejects.toThrow(/after-abort/);
      } finally {
        spy.mockRestore();
      }
    } finally {
      process.env.PATH = originalPath;
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('aborts an in-flight eth_chainId RPC via AbortSignal, cleans up stateDiff.json, and releases the lock', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'state-diff-rpc-abort-'));
    const evmDir = path.join(tmpRoot, 'evm');
    await fs.mkdir(evmDir, { recursive: true });
    const stateDiffFile = path.join(evmDir, 'stateDiff.json');
    const controller = new AbortController();
    const client = new StateDiffClient(0, tmpRoot);

    let markRpcHit!: () => void;
    const rpcHit = new Promise<void>(resolve => {
      markRpcHit = resolve;
    });
    const server = http.createServer(() => {
      markRpcHit();
      // Intentionally keep the connection open until aborted.
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Failed to bind local test HTTP server');
    }
    const rpcUrl = `http://127.0.0.1:${address.port}`;

    const spy = spyRunCommand(client).mockImplementation(async () => {
      await fs.writeFile(stateDiffFile, '{}');
      return mockResult({ code: 0 });
    });

    try {
      const startedAt = Date.now();
      const runPromise = client.simulate(rpcUrl, ['forge', 'script', 'A'], evmDir, {
        signal: controller.signal,
      });
      void runPromise.catch(() => {});

      await rpcHit;
      const responseAborted = new Error('Response aborted');
      responseAborted.name = 'ResponseAborted';
      controller.abort(responseAborted);
      const abortErr = await runPromise.catch(err => err);
      expect(isAbortError(abortErr)).toBe(true);
      expect(abortErr).toBeInstanceOf(Error);
      expect((abortErr as Error).message).toMatch(/was aborted/);
      expect(Date.now() - startedAt).toBeLessThan(5000);
      await expect(fs.access(stateDiffFile)).rejects.toThrow();

      // Lock is released immediately after RPC abort, so a follow-up simulation can enter.
      spy.mockResolvedValueOnce(mockResult({ stderr: 'after-rpc-abort' }));
      await expect(client.simulate(rpcUrl, ['forge', 'script', 'B'], evmDir)).rejects.toThrow(
        /after-rpc-abort/
      );
    } finally {
      spy.mockRestore();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('times out a hung eth_chainId RPC consistently even without a caller AbortSignal', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'state-diff-rpc-timeout-'));
    const evmDir = path.join(tmpRoot, 'evm');
    await fs.mkdir(evmDir, { recursive: true });
    const stateDiffFile = path.join(evmDir, 'stateDiff.json');
    const client = new StateDiffClient(0, tmpRoot);

    let markRpcHit!: () => void;
    const rpcHit = new Promise<void>(resolve => {
      markRpcHit = resolve;
    });
    const server = http.createServer(() => {
      markRpcHit();
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Failed to bind local test HTTP server');
    }
    const rpcUrl = `http://127.0.0.1:${address.port}`;

    const timeoutController = new AbortController();
    const timeoutSpy = jest
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValueOnce(timeoutController.signal);
    const spy = spyRunCommand(client).mockImplementation(async () => {
      await fs.writeFile(stateDiffFile, '{}');
      return mockResult({ code: 0 });
    });

    try {
      const runPromise = client.simulate(rpcUrl, ['forge', 'script', 'A'], evmDir);
      void runPromise.catch(() => {});
      await rpcHit;
      timeoutController.abort(
        new DOMException('The operation was aborted due to timeout', 'TimeoutError')
      );
      await expect(runPromise).rejects.toThrow(/eth_chainId RPC timed out after 10000ms/);
      await expect(fs.access(stateDiffFile)).rejects.toThrow();
    } finally {
      timeoutSpy.mockRestore();
      spy.mockRestore();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('rejects non-HTTP rpcUrl before running forge and without leaking URL secrets', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'state-diff-bad-rpc-'));
    const evmDir = path.join(tmpRoot, 'evm');
    await fs.mkdir(evmDir, { recursive: true });
    const client = new StateDiffClient(0, tmpRoot);
    const spy = spyRunCommand(client);

    try {
      const err = await client
        .simulate('ws://127.0.0.1:8545/v2/secret-token', ['forge', 'script', 'A'], evmDir)
        .catch(e => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe('Invalid RPC URL protocol: must be http: or https:');
      expect((err as Error).message).not.toContain('secret-token');
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it.each(['', '0x0', null])(
    'rejects malformed or non-positive eth_chainId response (%p) and cleans up stateDiff.json',
    async badChainId => {
      const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'state-diff-bad-chainid-'));
      const evmDir = path.join(tmpRoot, 'evm');
      await fs.mkdir(evmDir, { recursive: true });
      const stateDiffFile = path.join(evmDir, 'stateDiff.json');
      const client = new StateDiffClient(0, tmpRoot);
      const server = await startJsonRpcServer((parsed, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: badChainId }));
      });
      const spy = spyRunCommand(client).mockImplementation(async () => {
        await fs.writeFile(stateDiffFile, '{}');
        return mockResult({ code: 0 });
      });

      try {
        await expect(client.simulate(server.url, ['forge', 'script', 'A'], evmDir)).rejects.toThrow(
          /^Invalid eth_chainId response: expected positive hex quantity$/
        );
        await expect(fs.access(stateDiffFile)).rejects.toThrow();
      } finally {
        spy.mockRestore();
        await server.close();
        await fs.rm(tmpRoot, { recursive: true, force: true });
      }
    }
  );

  it('does not attempt duplicate cleanup when pre-spawn stateDiff.json removal fails', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'state-diff-prespawn-fail-'));
    const evmDir = path.join(tmpRoot, 'evm');
    await fs.mkdir(path.join(evmDir, 'stateDiff.json'), { recursive: true });
    const client = new StateDiffClient(0, tmpRoot);
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const spy = spyRunCommand(client);

    try {
      await expect(
        client.simulate('http://127.0.0.1:8545', ['forge', 'script', 'A'], evmDir)
      ).rejects.toThrow(/Failed to delete stateDiff\.json/);
      expect(spy).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();

      // Lock was still released despite the pre-spawn cleanup failure.
      await fs.rmdir(path.join(evmDir, 'stateDiff.json'));
      spy.mockResolvedValueOnce(mockResult({ stderr: 'after-prespawn-fail' }));
      await expect(
        client.simulate('http://127.0.0.1:8545', ['forge', 'script', 'B'], evmDir)
      ).rejects.toThrow(/after-prespawn-fail/);
    } finally {
      spy.mockRestore();
      warnSpy.mockRestore();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('rejects disallowed forge commands before spawning or acquiring the simulation lock', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'state-diff-cmd-validate-'));
    const evmDir = path.join(tmpRoot, 'evm');
    await fs.mkdir(evmDir, { recursive: true });
    const client = new StateDiffClient(0, tmpRoot);
    const spy = spyRunCommand(client);

    try {
      await expect(
        client.simulate('http://127.0.0.1:8545', ['bash', '-c', 'id'], evmDir)
      ).rejects.toThrow(/Disallowed command/);
      await expect(
        client.simulate(
          'http://127.0.0.1:8545',
          ['forge', 'script', 'A', '--mnemonics', 'x'],
          evmDir
        )
      ).rejects.toThrow(/not allowed/);
      await expect(
        client.simulate('http://127.0.0.1:8545', ['PATH=/tmp', 'forge', 'script', 'A'], evmDir)
      ).rejects.toThrow(/Environment variable "PATH" is not allowed/);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('preserves quoted command formatting in result.cmd via formatForgeCommand', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'state-diff-cmd-format-'));
    const evmDir = path.join(tmpRoot, 'evm');
    await fs.mkdir(evmDir, { recursive: true });
    const stateDiffFile = path.join(evmDir, 'stateDiff.json');
    const client = new StateDiffClient(0, tmpRoot);
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x1' }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Failed to bind local test HTTP server');
    }
    const rpcUrl = `http://127.0.0.1:${address.port}`;
    const emptyArray = encodeAbiParameters([{ type: 'bytes[]' }], [[]]);
    const emptyOverrides = encodeAbiParameters(
      [
        {
          type: 'tuple',
          components: [
            { name: 'from', type: 'address' },
            { name: 'to', type: 'address' },
            { name: 'data', type: 'bytes' },
            {
              name: 'stateOverrides',
              type: 'tuple[]',
              components: [
                { name: 'contractAddress', type: 'address' },
                {
                  name: 'overrides',
                  type: 'tuple[]',
                  components: [
                    { name: 'key', type: 'bytes32' },
                    { name: 'value', type: 'bytes32' },
                  ],
                },
              ],
            },
          ],
        },
      ],
      [
        {
          from: '0x0000000000000000000000000000000000000001',
          to: '0x0000000000000000000000000000000000000002',
          data: '0x',
          stateOverrides: [],
        },
      ]
    );
    const stateDiffPayload = JSON.stringify({
      targetSafe: '0x0000000000000000000000000000000000000001',
      dataToSign: `0x1901${'a'.repeat(64)}${'b'.repeat(64)}`,
      stateDiff: emptyArray,
      preimages: emptyArray,
      overrides: emptyOverrides,
    });
    const spy = spyRunCommand(client).mockImplementation(async () => {
      await fs.writeFile(stateDiffFile, stateDiffPayload);
      return mockResult({ code: 0 });
    });

    try {
      const { result, forgeOutputTruncated } = await client.simulate(
        rpcUrl,
        ['NOTE=hello world', 'forge', 'script', 'Test', '--sig', 'run(uint256, address)'],
        evmDir
      );
      expect(result.cmd).toBe("NOTE='hello world' forge script Test --sig 'run(uint256, address)'");
      expect(forgeOutputTruncated).toBe(false);

      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        spy.mockImplementationOnce(async () => {
          await fs.writeFile(stateDiffFile, stateDiffPayload);
          return mockResult({ code: 0, stdoutTruncated: true });
        });
        const truncatedSim = await client.simulate(rpcUrl, ['forge', 'script', 'Test'], evmDir);
        expect(truncatedSim.forgeOutputTruncated).toBe(true);
      } finally {
        warnSpy.mockRestore();
      }
    } finally {
      spy.mockRestore();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('rejects script targets that escape allowedDir lexically or via symlink, while allowing standby paths within allowedDir', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'state-diff-script-contain-'));
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'state-diff-script-outside-'));
    const evmDir = path.join(tmpRoot, 'active', 'evm');
    const standbyScriptDir = path.join(tmpRoot, 'standby', 'evm', 'tasks', 'demo', 'script');
    await fs.mkdir(evmDir, { recursive: true });
    await fs.mkdir(standbyScriptDir, { recursive: true });
    await fs.writeFile(path.join(standbyScriptDir, 'Demo.s.sol'), '// ok\n');

    const outsideScript = path.join(outsideDir, 'Evil.s.sol');
    await fs.writeFile(outsideScript, '// evil\n');
    const symlinkScript = path.join(evmDir, 'EvilLink.s.sol');
    await fs.symlink(outsideScript, symlinkScript);
    const extensionlessSymlink = path.join(evmDir, 'EvilLink');
    await fs.symlink(outsideScript, extensionlessSymlink);
    const outsideSubDir = path.join(outsideDir, 'sub');
    await fs.mkdir(outsideSubDir, { recursive: true });
    const symlinkSubDir = path.join(evmDir, 'link');
    await fs.symlink(outsideSubDir, symlinkSubDir);

    const client = new StateDiffClient(0, tmpRoot);
    const spy = spyRunCommand(client).mockResolvedValue(mockResult({ stderr: 'reached-spawn' }));

    try {
      await expect(
        client.simulate(
          'http://127.0.0.1:8545',
          ['forge', 'script', '../../../outside/Evil.s.sol:Evil'],
          evmDir
        )
      ).rejects.toThrow(/Path traversal detected/);

      await expect(
        client.simulate('http://127.0.0.1:8545', ['forge', 'script', 'EvilLink.s.sol:Evil'], evmDir)
      ).rejects.toThrow(/Path traversal detected/);

      await expect(
        client.simulate('http://127.0.0.1:8545', ['forge', 'script', 'EvilLink'], evmDir)
      ).rejects.toThrow(/Path traversal detected/);

      await expect(
        client.simulate('http://127.0.0.1:8545', ['forge', 'script', 'EvilLink:Evil'], evmDir)
      ).rejects.toThrow(/Path traversal detected/);

      await expect(
        client.simulate(
          'http://127.0.0.1:8545',
          ['forge', 'script', 'link/../Evil.s.sol:Evil'],
          evmDir
        )
      ).rejects.toThrow(/Path traversal detected/);

      expect(spy).not.toHaveBeenCalled();

      await expect(
        client.simulate(
          'http://127.0.0.1:8545',
          ['forge', 'script', '../../standby/evm/tasks/demo/script/Demo.s.sol:Demo'],
          evmDir
        )
      ).rejects.toThrow(/reached-spawn/);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
      await fs.rm(tmpRoot, { recursive: true, force: true });
      await fs.rm(outsideDir, { recursive: true, force: true });
    }
  });
});
