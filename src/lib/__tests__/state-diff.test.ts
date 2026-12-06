import { describe, expect, it, jest } from '@jest/globals';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { Address, Hex } from 'viem';
import {
  addressMappingSlot,
  arrayDataSlot,
  collectMappingKeys,
  ContractCfg,
  parseAndValidateForgeCommand,
  resolveSlot,
  SlotCfg,
  SimulationInProgressError,
  StateDiffClient,
} from '../state-diff';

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
          // Reverted storage write inside a non-reverted call must be ignored.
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
      // Entire reverted subcall must be ignored.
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
    ['wrong version byte', `0x1900${domain}${message}`],
    ['arbitrary 0x prefix', `0xdead${domain}${message}`],
    ['missing 0x1901 prefix', `0x${domain}${message}`],
    ['missing 0x', `1901${domain}${message}`],
    ['too short', `0x1901${domain}${'b'.repeat(62)}`],
    ['too long', `0x1901${domain}${message}00`],
    ['non-hex characters', `0x1901${'g'.repeat(128)}`],
    ['embedded whitespace', `0x1901${domain} ${message.slice(1)}`],
  ])('rejects malformed dataToSign (%s)', (_label, input) => {
    expect(() => client['getDomainAndMessageHashes'](input)).toThrow();
  });
});

describe('StateDiffClient.runCommand', () => {
  const client = new StateDiffClient();

  it('rejects cleanly when spawning a nonexistent binary (ENOENT)', async () => {
    await expect(
      client['runCommand'](
        'definitely-not-a-real-binary-xyz-12345',
        [],
        process.cwd(),
        5000,
        process.env
      )
    ).rejects.toThrow(/ENOENT/);
  });

  it('rejects with a timeout error when a command times out on SIGTERM', async () => {
    await expect(
      client['runCommand'](
        process.execPath,
        ['-e', 'setInterval(() => {}, 1000)'],
        process.cwd(),
        100,
        process.env,
        100
      )
    ).rejects.toThrow(/timed out after 100ms/);
  });

  it('escalates to SIGKILL and rejects with a timeout error when a child ignores SIGTERM', async () => {
    const startedAt = Date.now();
    await expect(
      client['runCommand'](
        '/bin/sh',
        ['-c', 'trap "" TERM; exec sleep 60'],
        process.cwd(),
        150,
        process.env,
        150
      )
    ).rejects.toThrow(/timed out after 150ms/);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(250);
  });
});

describe('StateDiffClient.simulate concurrency guard', () => {
  it('rejects overlapping simulations in the same resolved evmDir and releases on exit', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'state-diff-lock-'));
    const evmDir = path.join(tmpRoot, 'evm');
    const otherDir = path.join(tmpRoot, 'other-evm');
    const symlinkDir = path.join(tmpRoot, 'evm-link');
    await fs.mkdir(evmDir, { recursive: true });
    await fs.mkdir(otherDir, { recursive: true });
    await fs.symlink(evmDir, symlinkDir);

    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>(resolve => {
      releaseFirst = resolve;
    });

    const clientA = new StateDiffClient(0, tmpRoot);
    const clientB = new StateDiffClient(0, tmpRoot);

    const spyA = jest
      .spyOn(
        clientA as unknown as {
          runCommand: () => Promise<{ stdout: string; stderr: string; code: number | null }>;
        },
        'runCommand'
      )
      .mockImplementation(async () => {
        await firstBlocked;
        return { stdout: '', stderr: 'boom', code: 1 };
      });
    const spyB = jest
      .spyOn(
        clientB as unknown as {
          runCommand: () => Promise<{ stdout: string; stderr: string; code: number | null }>;
        },
        'runCommand'
      )
      .mockResolvedValue({ stdout: '', stderr: 'boom', code: 1 });

    try {
      const firstRun = clientA.simulate('http://127.0.0.1:8545', ['forge', 'script', 'A'], evmDir);

      // Same evmDir via a different client instance and via a symlink must both reject.
      await expect(
        clientB.simulate('http://127.0.0.1:8545', ['forge', 'script', 'B'], evmDir)
      ).rejects.toBeInstanceOf(SimulationInProgressError);
      await expect(
        clientB.simulate('http://127.0.0.1:8545', ['forge', 'script', 'B'], symlinkDir)
      ).rejects.toBeInstanceOf(SimulationInProgressError);

      // A distinct evmDir is not blocked.
      await expect(
        clientB.simulate('http://127.0.0.1:8545', ['forge', 'script', 'C'], otherDir)
      ).rejects.toThrow(/exit code 1/);

      // Rejecting overlapping calls must not have cleared the active lock.
      await expect(
        clientB.simulate('http://127.0.0.1:8545', ['forge', 'script', 'B'], evmDir)
      ).rejects.toBeInstanceOf(SimulationInProgressError);

      releaseFirst();
      await expect(firstRun).rejects.toThrow(/exit code 1/);

      // Once the first run settles, the lock is released and another run can enter.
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
});

describe('parseAndValidateForgeCommand and extractCommandDetails', () => {
  const client = new StateDiffClient();

  it('parses valid forge and mise exec -- forge commands with uppercase env vars', () => {
    const forgeParts = parseAndValidateForgeCommand(
      `L2_GAS_LIMIT=1000000 SIMULATE_WITHOUT_LEDGER=1 EXTRA_FLAG="--foo=bar" forge script script/Upgrade.s.sol:Upgrade --sig 'run(uint256, address)' --sender 0x1234`
    );
    expect(forgeParts).toEqual([
      'L2_GAS_LIMIT=1000000',
      'SIMULATE_WITHOUT_LEDGER=1',
      'EXTRA_FLAG=--foo=bar',
      'forge',
      'script',
      'script/Upgrade.s.sol:Upgrade',
      '--sig',
      'run(uint256, address)',
      '--sender',
      '0x1234',
    ]);
    expect(client['extractCommandDetails'](forgeParts)).toEqual({
      command: 'forge',
      args: [
        'script',
        'script/Upgrade.s.sol:Upgrade',
        '--sig',
        'run(uint256, address)',
        '--sender',
        '0x1234',
      ],
      env: {
        L2_GAS_LIMIT: '1000000',
        SIMULATE_WITHOUT_LEDGER: '1',
        EXTRA_FLAG: '--foo=bar',
      },
    });

    const miseParts = parseAndValidateForgeCommand(
      `FOUNDRY_PROFILE=default mise exec -- forge script script/Upgrade.s.sol --sig 'run()'`
    );
    expect(miseParts).toEqual([
      'FOUNDRY_PROFILE=default',
      'mise',
      'exec',
      '--',
      'forge',
      'script',
      'script/Upgrade.s.sol',
      '--sig',
      'run()',
    ]);
    expect(client['extractCommandDetails'](miseParts)).toEqual({
      command: 'mise',
      args: ['exec', '--', 'forge', 'script', 'script/Upgrade.s.sol', '--sig', 'run()'],
      env: { FOUNDRY_PROFILE: 'default' },
    });
  });

  it.each([
    ['empty string', ''],
    ['whitespace only', '   '],
    ['env vars only', 'L2_GAS_LIMIT=123'],
    ['semicolon operator', 'forge script Test; id'],
    ['logical and', 'forge script Test && id'],
    ['logical or', 'forge script Test || id'],
    ['pipe operator', 'forge script Test | cat'],
    ['output redirect', 'forge script Test > /tmp/out'],
    ['input redirect', 'forge script Test < /etc/passwd'],
    ['subshell', 'forge script $(whoami)'],
    ['background operator', 'forge script Test &'],
    ['glob wildcard', 'forge script *.sol'],
    ['comment token', 'forge script Test # comment'],
    ['arbitrary binary', 'bash -c "echo hi"'],
    ['absolute path to forge', '/usr/local/bin/forge script Test'],
    ['relative path to forge', './forge script Test'],
    ['mise run', 'mise run build'],
    ['mise exec non-forge', 'mise exec -- bash -c id'],
    ['mise exec extra flag', 'mise exec -C /tmp -- forge script Test'],
    ['mise exec missing separator', 'mise exec forge script Test'],
    ['--ffi flag on forge', 'forge script Test --ffi'],
    ['--ffi=true flag on forge', 'forge script Test --ffi=true'],
    ['--ffi=false flag on forge', 'forge script Test --ffi=false'],
    ['--ffi flag on mise exec -- forge', 'mise exec -- forge script Test --ffi'],
    ['--ffi=1 flag on mise exec -- forge', 'mise exec -- forge script Test --ffi=1'],
    ['lowercase env var', 'foo=bar forge script Test'],
    ['underscore-prefixed env var', '_FOO=bar forge script Test'],
    ['digit-prefixed env var', '1FOO=bar forge script Test'],
    ['hyphenated env var', 'FOO-BAR=1 forge script Test'],
    ['empty env var name', '=bar forge script Test'],
  ])('rejects invalid command (%s)', (_label, cmd) => {
    expect(() => parseAndValidateForgeCommand(cmd)).toThrow();
  });

  it.each([
    'PATH',
    'LD_PRELOAD',
    'LD_LIBRARY_PATH',
    'DYLD_INSERT_LIBRARIES',
    'DYLD_LIBRARY_PATH',
    'NODE_OPTIONS',
    'NODE_PATH',
    'MISE_CONFIG_FILE',
    'MISE_TRUSTED_CONFIG_PATHS',
    'FOUNDRY_FFI',
    'SHELL',
    'ENV',
    'BASH_ENV',
    'IFS',
    'HOME',
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
    'NO_PROXY',
    'SSL_CERT_FILE',
    'GOPATH',
    'GOBIN',
  ])(
    'rejects denied env var %s in both parseAndValidateForgeCommand and extractCommandDetails',
    envVar => {
      const cmd = `${envVar}=bad forge script Test`;
      expect(() => parseAndValidateForgeCommand(cmd)).toThrow(
        new RegExp(`Environment variable "${envVar}" is not allowed`)
      );
      expect(() =>
        client['extractCommandDetails']([`${envVar}=bad`, 'forge', 'script', 'Test'])
      ).toThrow(new RegExp(`Environment variable "${envVar}" is not allowed`));
    }
  );

  it('enforces the same command allowlist and --ffi ban directly in extractCommandDetails', () => {
    expect(() => client['extractCommandDetails'](['sh', '-c', 'id'])).toThrow(/Disallowed command/);
    expect(() => client['extractCommandDetails'](['mise', 'exec', '--', 'sh'])).toThrow(
      /Disallowed command/
    );
    expect(() => client['extractCommandDetails'](['forge', 'script', 'Test', '--ffi'])).toThrow(
      /--ffi/
    );
    expect(() =>
      client['extractCommandDetails'](['mise', 'exec', '--', 'forge', 'script', '--ffi=true'])
    ).toThrow(/--ffi=true/);
  });
});
