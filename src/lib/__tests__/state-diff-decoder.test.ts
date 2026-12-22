import { describe, expect, it } from '@jest/globals';
import { type Address, encodeAbiParameters, type Hex, parseAbiParameters } from 'viem';
import { hashSafeTxTypedData } from '../safe-typed-data';
import {
  decodeStateDiffFile,
  resolveContractsConfig,
  type ResolvedContractsConfig,
} from '../state-diff-decoder';

const slot = (n: number): Hex => `0x${n.toString(16).padStart(64, '0')}` as Hex;

const offsetSlot = (base: Hex, i: number): Hex =>
  `0x${(BigInt(base) + BigInt(i)).toString(16).padStart(64, '0')}` as Hex;

const slotCfg = (
  summary: string,
  extra: {
    overrideMeaning?: string;
    allowDifference?: boolean;
    allowOverrideDifference?: boolean;
    elements?: {
      label: string;
      summary: string;
      maxSlots: number;
      perSlot?: number;
      allowDifference?: boolean;
    };
  } = {}
) => ({
  summary,
  overrideMeaning: '',
  allowDifference: false,
  allowOverrideDifference: false,
  ...extra,
});

const OVERRIDES_ABI = parseAbiParameters(
  '(address from, address to, bytes data, (address contractAddress, (bytes32 key, bytes32 value)[] overrides)[] stateOverrides)'
);
const STATE_DIFF_ABI = parseAbiParameters(
  '((uint256 forkId, uint256 chainId) chainInfo, uint8 kind, address account, address accessor, bool initialized, uint256 oldBalance, uint256 newBalance, bytes deployedCode, uint256 value, bytes data, bool reverted, (address account, bytes32 slot, bool isWrite, bytes32 previousValue, bytes32 newValue, bool reverted)[] storageAccesses, uint64 depth, uint64 oldNonce, uint64 newNonce)[]'
);
const PREIMAGES_ABI = parseAbiParameters('(bytes32 slot, bytes32 parent, bytes32 key)[]');
const SAFE_TX_ABI = parseAbiParameters(
  '(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 nonce)'
);

const ZERO_ADDR: Address = '0x0000000000000000000000000000000000000000';
const SAFE_ADDR: Address = '0x00000000000000000000000000000000000000aa';
const CHECKSUM_SAFE = '0x00000000000000000000000000000000000000AA';
const PROTOCOL_ADDR: Address = '0x0000000000000000000000000000000000000001';
const OTHER_ADDR: Address = '0x0000000000000000000000000000000000000002';

const APPROVED_HASHES_SLOT = slot(8);
// Verified against the Cobalt upgrade validation file for Zeronet: `cast keccak` of
// `abi.encode(uint256(1))` and `abi.encode(uint256(2))`.
const TIMESTAMPS_BASE: Hex = '0xb10e2d527612073b26eecdfd717e6a320cf44b4afac2b0732d9fcbe2b7fa0cf6';
const SCHEDULE_ID_BASE: Hex = '0x405787fa12a823e0f2b7631cc41b3ba8828b3321ca811111fa75cd3aa3bb5ace';
// From the Cobalt base-signer validation file:
// keccak256(abi.encode(0x2c1475476B586d66a85bC65A5aB396BBbAa4f3aD, uint256(8))).
const COBALT_SENDER: Address = '0x2c1475476B586d66a85bC65A5aB396BBbAa4f3aD';
const COBALT_INTERMEDIATE_APPROVAL_SLOT: Hex =
  '0x960f4db936d2c46564d4489ec93daed037344f5653edc02f872d6d03a8e6fb9d';

const DEFAULT_DATA_TO_SIGN = `0x1901${'a1'.repeat(32)}${'b2'.repeat(32)}`;

type StorageAccessInput = {
  account: Address;
  slot: Hex;
  isWrite: boolean;
  previousValue: Hex;
  newValue: Hex;
  reverted?: boolean;
};

type AccountAccessInput = {
  account: Address;
  kind?: number;
  oldBalance?: bigint;
  newBalance?: bigint;
  reverted?: boolean;
  storageAccesses?: readonly StorageAccessInput[];
};

type FixtureInput = {
  targetSafe?: string;
  dataToSign?: string;
  from?: Address;
  to?: Address;
  stateOverrides?: readonly {
    contractAddress: Address;
    overrides: readonly { key: Hex; value: Hex }[];
  }[];
  accesses?: readonly AccountAccessInput[];
  preimages?: readonly { slot: Hex; parent: Hex; key?: Hex }[];
  safeTx?: string;
};

function buildStateDiffPayload(input: FixtureInput = {}) {
  const overrides = encodeAbiParameters(OVERRIDES_ABI, [
    {
      from: input.from ?? SAFE_ADDR,
      to: input.to ?? OTHER_ADDR,
      data: '0x1234',
      stateOverrides: (input.stateOverrides ?? []).map(o => ({
        contractAddress: o.contractAddress,
        overrides: [...o.overrides],
      })),
    },
  ]);

  const stateDiff = encodeAbiParameters(STATE_DIFF_ABI, [
    (input.accesses ?? []).map(a => ({
      chainInfo: { forkId: BigInt(0), chainId: BigInt(1) },
      kind: a.kind ?? 0,
      account: a.account,
      accessor: OTHER_ADDR,
      initialized: true,
      oldBalance: a.oldBalance ?? BigInt(0),
      newBalance: a.newBalance ?? BigInt(0),
      deployedCode: '0x' as Hex,
      value: BigInt(0),
      data: '0x' as Hex,
      reverted: a.reverted ?? false,
      storageAccesses: (a.storageAccesses ?? []).map(s => ({
        account: s.account,
        slot: s.slot,
        isWrite: s.isWrite,
        previousValue: s.previousValue,
        newValue: s.newValue,
        reverted: s.reverted ?? false,
      })),
      depth: BigInt(0),
      oldNonce: BigInt(0),
      newNonce: BigInt(0),
    })),
  ]);

  const preimages = encodeAbiParameters(PREIMAGES_ABI, [
    (input.preimages ?? []).map(p => ({
      slot: p.slot,
      parent: p.parent,
      key: p.key ?? slot(0),
    })),
  ]);

  return {
    targetSafe: input.targetSafe ?? SAFE_ADDR,
    dataToSign: input.dataToSign ?? DEFAULT_DATA_TO_SIGN,
    stateDiff,
    preimages,
    overrides,
    ...(input.safeTx !== undefined ? { safeTx: input.safeTx } : {}),
  };
}

function buildTestConfig(): ResolvedContractsConfig {
  return resolveContractsConfig({
    contracts: {
      '1': {
        [SAFE_ADDR]: {
          name: 'Proxy Admin Owner - Zeronet',
          slots: {
            [slot(5)]: slotCfg('Increments the nonce', { overrideMeaning: 'Overrides nonce' }),
            [APPROVED_HASHES_SLOT]: slotCfg('Sets an approval for this transaction'),
          },
        },
        [PROTOCOL_ADDR]: {
          name: 'ProtocolVersions - Zeronet',
          slots: {
            [slot(1)]: slotCfg('Updates the number of registered upgrades (_timestamps length).', {
              elements: {
                label: '_timestamps',
                summary: 'L2 activation timestamps for these upgrade ids.',
                perSlot: 4,
                maxSlots: 32,
              },
            }),
            [slot(2)]: slotCfg('Updates the length of the schedule commitment hash chain.', {
              elements: {
                label: '_upgradeScheduleId',
                summary: 'schedule commitment hash-chain link.',
                maxSlots: 128,
              },
            }),
          },
        },
      },
    },
    storageLayouts: {},
  });
}

function decodeFixture(input: FixtureInput, config: ResolvedContractsConfig = buildTestConfig()) {
  return decodeStateDiffFile(buildStateDiffPayload(input), {
    cmd: 'forge script Test',
    ledgerId: 0,
    rpcUrl: 'https://eth.example',
    chainId: '1',
    config,
  });
}

describe('contracts.json config resolution', () => {
  it('resolves the bundled contracts.json when no custom config is passed', () => {
    const mainnetSafe: Address = '0x9855054731540a48b28990b63dcf4f33d8ae46a1';
    const decoded = decodeStateDiffFile(
      buildStateDiffPayload({
        targetSafe: mainnetSafe,
        accesses: [
          {
            account: mainnetSafe,
            storageAccesses: [
              {
                account: mainnetSafe,
                slot: slot(5),
                isWrite: true,
                previousValue: slot(0),
                newValue: slot(1),
              },
            ],
          },
        ],
      }),
      {
        cmd: 'forge script Test',
        ledgerId: 0,
        rpcUrl: 'https://eth.example',
        chainId: '1',
      }
    );

    expect(decoded.result.stateChanges[0]).toMatchObject({
      name: 'CB Coordinator Safe - Mainnet',
      changes: [{ key: slot(5), description: 'Increments the nonce' }],
    });
  });

  it('normalizes checksummed contract addresses and uppercase slot keys via storageLayouts references', () => {
    const mixedCaseAddr = '0xAAbbCCDdeEFf00112233445566778899aABBcCDd' as Address;
    const upperSlot = `0x${'AB'.repeat(32)}` as Hex;
    const config = resolveContractsConfig({
      contracts: {
        '1': {
          [mixedCaseAddr]: {
            name: 'Example',
            slots: '{{storageLayouts.demo}}',
          },
        },
      },
      storageLayouts: {
        demo: {
          [upperSlot]: slotCfg('Demo slot'),
        },
      },
    });

    const decoded = decodeFixture(
      {
        accesses: [
          {
            account: mixedCaseAddr.toLowerCase() as Address,
            storageAccesses: [
              {
                account: mixedCaseAddr.toLowerCase() as Address,
                slot: upperSlot.toLowerCase() as Hex,
                isWrite: true,
                previousValue: slot(0),
                newValue: slot(1),
              },
            ],
          },
        ],
      },
      config
    );

    expect(decoded.result.stateChanges[0]).toMatchObject({
      name: 'Example',
      changes: [{ description: 'Demo slot' }],
    });
  });

  it('rejects malformed contracts config, non-canonical chain IDs, and bad keys', () => {
    expect(() => resolveContractsConfig({ contracts: {}, storageLayouts: 'bad' })).toThrow();
    for (const badChainId of ['not-a-chain', '0', '01']) {
      expect(() =>
        resolveContractsConfig({ contracts: { [badChainId]: {} }, storageLayouts: {} })
      ).toThrow(/Chain ID/);
    }
    for (const badAddress of ['0x1234', '0x9855054731540a48b28990b63dcf4f33d8ae46A1']) {
      expect(() =>
        resolveContractsConfig({
          contracts: { '1': { [badAddress]: { name: 'BadAddress', slots: {} } } },
          storageLayouts: {},
        })
      ).toThrow(/Contract address/);
    }
    expect(() =>
      resolveContractsConfig({
        contracts: {
          '1': {
            [PROTOCOL_ADDR]: { name: 'BadSlotKey', slots: { '0x1234': slotCfg('bad') } },
          },
        },
        storageLayouts: {},
      })
    ).toThrow(/Slot key/);
  });

  it('rejects invalid template syntax, missing layouts, prototype keys, unknown keys, and case collisions', () => {
    const addrLower = '0x00000000000000000000000000000000000000aa';
    const addrUpper = '0x00000000000000000000000000000000000000AA';

    expect(() =>
      resolveContractsConfig({
        contracts: { '1': { [PROTOCOL_ADDR]: { name: 'A', slots: '{{other.foo}}' } } },
        storageLayouts: {},
      })
    ).toThrow(/Invalid slots reference/);

    expect(() =>
      resolveContractsConfig({
        contracts: { '1': { [PROTOCOL_ADDR]: { name: 'A', slots: '{{storageLayouts.missing}}' } } },
        storageLayouts: {},
      })
    ).toThrow(/Missing storageLayouts\.missing/);

    expect(() =>
      resolveContractsConfig({
        contracts: {
          '1': { [PROTOCOL_ADDR]: { name: 'A', slots: '{{storageLayouts.toString}}' } },
        },
        storageLayouts: {},
      })
    ).toThrow(/Missing storageLayouts\.toString/);

    expect(() =>
      resolveContractsConfig(JSON.parse('{"contracts":{},"storageLayouts":{"__proto__":{}}}'))
    ).toThrow(/__proto__/);

    expect(() =>
      resolveContractsConfig(JSON.parse('{"contracts":{"__proto__":{}},"storageLayouts":{}}'))
    ).toThrow(/__proto__/);

    expect(() =>
      resolveContractsConfig({
        contracts: {},
        storageLayouts: { constructor: {} },
      })
    ).toThrow(/reserved/i);

    expect(() =>
      resolveContractsConfig({
        contracts: {},
        storageLayouts: { 'bad}}name': {} },
      })
    ).toThrow(/Layout name/);

    expect(() =>
      resolveContractsConfig({
        contracts: {
          '1': { [PROTOCOL_ADDR]: { name: 'A', slots: '{{storageLayouts.__proto__}}' } },
        },
        storageLayouts: {},
      })
    ).toThrow(/Missing storageLayouts\.__proto__/);

    expect(() =>
      resolveContractsConfig({
        contracts: {},
        storageLayouts: { demo: { [slot(1)]: { ...slotCfg('typo'), allowDifferences: true } } },
      })
    ).toThrow();

    expect(() =>
      resolveContractsConfig({ contracts: {}, storageLayouts: {}, extraRootKey: true })
    ).toThrow();

    expect(() =>
      resolveContractsConfig({
        contracts: {
          '1': {
            [addrLower]: { name: 'First', slots: {} },
            [addrUpper]: { name: 'Second', slots: {} },
          },
        },
        storageLayouts: {},
      })
    ).toThrow(/Duplicate contract address/);

    expect(() =>
      resolveContractsConfig({
        contracts: {},
        storageLayouts: {
          demo: {
            [`0x${'ab'.repeat(32)}`]: slotCfg('lower'),
            [`0x${'AB'.repeat(32)}`]: slotCfg('upper'),
          },
        },
      })
    ).toThrow(/Duplicate slot key/);
  });

  it('freezes resolved contract configs so shared layouts cannot be mutated', () => {
    const config = resolveContractsConfig({
      contracts: {
        '1': {
          [PROTOCOL_ADDR]: { name: 'First', slots: '{{storageLayouts.demo}}' },
          [OTHER_ADDR]: { name: 'Second', slots: '{{storageLayouts.demo}}' },
        },
      },
      storageLayouts: {
        demo: {
          [slot(1)]: slotCfg('Demo slot', {
            elements: { label: '_demo', summary: 'demo element', maxSlots: 4 },
          }),
        },
      },
    });

    const assertDeeplyFrozen = (value: unknown, visited = new Set<unknown>()): number => {
      if (typeof value !== 'object' || value === null || visited.has(value)) return 0;
      visited.add(value);
      expect(Object.isFrozen(value)).toBe(true);
      let count = 1;
      for (const child of Object.values(value)) {
        count += assertDeeplyFrozen(child, visited);
      }
      return count;
    };
    expect(assertDeeplyFrozen(config)).toBeGreaterThanOrEqual(7);
  });
});

describe('decodeStateDiffFile', () => {
  it('decodes a complete stateDiff.json payload into TaskConfig and SafeTxTypedData', () => {
    const derivedApprovalSlot: Hex =
      '0xabc0000000000000000000000000000000000000000000000000000000000000';
    const safeTxMessage = {
      to: OTHER_ADDR,
      value: '0',
      data: '0x1234',
      operation: 0 as const,
      safeTxGas: '0',
      baseGas: '0',
      gasPrice: '0',
      gasToken: ZERO_ADDR,
      refundReceiver: ZERO_ADDR,
      nonce: '7',
    };
    const { domainHash, messageHash } = hashSafeTxTypedData({
      domain: { chainId: '1', verifyingContract: CHECKSUM_SAFE },
      message: safeTxMessage,
    });
    const encodedSafeTx = encodeAbiParameters(SAFE_TX_ABI, [
      {
        to: OTHER_ADDR,
        value: BigInt(0),
        data: '0x1234',
        operation: 0,
        safeTxGas: BigInt(0),
        baseGas: BigInt(0),
        gasPrice: BigInt(0),
        gasToken: ZERO_ADDR,
        refundReceiver: ZERO_ADDR,
        nonce: BigInt(7),
      },
    ]);

    const decoded = decodeStateDiffFile(
      buildStateDiffPayload({
        targetSafe: SAFE_ADDR,
        dataToSign: `0x1901${domainHash.slice(2)}${messageHash.slice(2)}`,
        stateOverrides: [
          { contractAddress: SAFE_ADDR, overrides: [{ key: slot(5), value: slot(9) }] },
        ],
        accesses: [
          {
            account: SAFE_ADDR,
            oldBalance: BigInt(10),
            newBalance: BigInt(25),
            storageAccesses: [
              {
                account: SAFE_ADDR,
                slot: derivedApprovalSlot,
                isWrite: true,
                previousValue: slot(0),
                newValue: slot(1),
              },
            ],
          },
        ],
        preimages: [{ slot: derivedApprovalSlot, parent: APPROVED_HASHES_SLOT, key: slot(1) }],
        safeTx: encodedSafeTx,
      }),
      {
        cmd: 'forge script Test',
        ledgerId: 3,
        rpcUrl: 'https://eth.example',
        chainId: '1',
        config: buildTestConfig(),
      }
    );

    expect(decoded.result.ledgerId).toBe(3);
    expect(decoded.result.expectedDomainAndMessageHashes).toEqual({
      address: CHECKSUM_SAFE,
      domainHash,
      messageHash,
    });
    expect(decoded.result.stateOverrides).toEqual([
      {
        name: 'Proxy Admin Owner - Zeronet',
        address: CHECKSUM_SAFE,
        overrides: [
          { key: slot(5), value: slot(9), description: 'Overrides nonce', allowDifference: false },
        ],
      },
    ]);
    expect(decoded.result.stateChanges).toEqual([
      {
        name: 'Proxy Admin Owner - Zeronet',
        address: CHECKSUM_SAFE,
        changes: [
          {
            key: derivedApprovalSlot,
            before: slot(0),
            after: slot(1),
            description: 'Sets an approval for this transaction',
            allowDifference: false,
          },
        ],
      },
    ]);
    expect(decoded.result.balanceChanges).toEqual([
      {
        name: 'Proxy Admin Owner - Zeronet',
        address: CHECKSUM_SAFE,
        field: 'ETH Balance (wei)',
        before: slot(10),
        after: slot(25),
        description: 'ETH balance change for this account',
        allowDifference: false,
      },
    ]);
    expect(decoded.safeTxTypedData).toEqual({
      domain: { chainId: '1', verifyingContract: CHECKSUM_SAFE },
      message: safeTxMessage,
    });
  });

  it('parses a valid whitespace-padded 0x1901 EIP-712 dataToSign payload', () => {
    const domain = 'a1'.repeat(32);
    const message = 'B2'.repeat(32);
    const decoded = decodeFixture({ dataToSign: `  0x1901${domain}${message}\n` });

    expect(decoded.result.expectedDomainAndMessageHashes).toEqual({
      address: CHECKSUM_SAFE,
      domainHash: `0x${domain}`,
      messageHash: `0x${message}`,
    });
  });

  const domain = 'a1'.repeat(32);
  const message = 'B2'.repeat(32);
  it.each([
    ['wrong version byte', `0x1900${domain}${message}`, /0x1901/],
    ['arbitrary 0x prefix', `0xdead${domain}${message}`, /0x1901/],
    ['missing 0x1901 prefix', `0x${domain}${message}`, /0x1901/],
    ['missing 0x', `1901${domain}${message}`, /0x1901/],
    ['too short', `0x1901${domain}${'b'.repeat(62)}`, /got 126 chars/],
    ['too long', `0x1901${domain}${message}00`, /got 130 chars/],
    ['non-hex characters', `0x1901${'g'.repeat(128)}`, /non-hex/],
    ['embedded whitespace', `0x1901${domain} ${message.slice(1)}`, /non-hex/],
  ])('rejects malformed dataToSign (%s)', (_label, dataToSign, pattern) => {
    expect(() => decodeFixture({ dataToSign })).toThrow(pattern);
  });
});

describe('storage slot resolution', () => {
  it('resolves directly declared slots and walks recorded mapping preimages', () => {
    const derived: Hex = '0xabc0000000000000000000000000000000000000000000000000000000000000';
    const decoded = decodeFixture({
      accesses: [
        {
          account: SAFE_ADDR,
          storageAccesses: [
            {
              account: SAFE_ADDR,
              slot: slot(5),
              isWrite: true,
              previousValue: slot(0),
              newValue: slot(1),
            },
            {
              account: SAFE_ADDR,
              slot: derived,
              isWrite: true,
              previousValue: slot(0),
              newValue: slot(1),
            },
          ],
        },
      ],
      preimages: [{ slot: derived, parent: APPROVED_HASHES_SLOT }],
    });

    const byKey = new Map(decoded.result.stateChanges[0].changes.map(c => [c.key, c]));
    expect(byKey.get(slot(5))?.description).toBe('Increments the nonce');
    expect(byKey.get(derived)?.description).toBe('Sets an approval for this transaction');
  });

  it('derives the nested mapping hop Foundry does not record using simulation addresses', () => {
    // A Safe's approvedHashes[owner][hash] is two levels deep, so Foundry only records
    // derived -> keccak256(abi.encode(owner, 8)) and nothing links that intermediate slot to slot 8.
    const derived: Hex = '0x22d07ae145e29a1354330c3907e8569a367528393f8a5a0438bc67b7b9c15f52';
    const baseInput: FixtureInput = {
      accesses: [
        {
          account: SAFE_ADDR,
          storageAccesses: [
            {
              account: SAFE_ADDR,
              slot: derived,
              isWrite: true,
              previousValue: slot(0),
              newValue: slot(1),
            },
          ],
        },
      ],
      preimages: [{ slot: derived, parent: COBALT_INTERMEDIATE_APPROVAL_SLOT }],
    };

    // Without COBALT_SENDER among simulation addresses, falls back to placeholder.
    expect(decodeFixture(baseInput).result.stateChanges[0].changes[0].description).toBe(
      '<<Summary>>'
    );

    // With COBALT_SENDER as `from`, `to`, override address, or diff address, derives the hop to slot 8.
    expect(
      decodeFixture({ ...baseInput, from: COBALT_SENDER }).result.stateChanges[0].changes[0]
        .description
    ).toBe('Sets an approval for this transaction');
    expect(
      decodeFixture({ ...baseInput, to: COBALT_SENDER }).result.stateChanges[0].changes[0]
        .description
    ).toBe('Sets an approval for this transaction');
    expect(
      decodeFixture({
        ...baseInput,
        stateOverrides: [{ contractAddress: COBALT_SENDER, overrides: [] }],
      }).result.stateChanges[0].changes[0].description
    ).toBe('Sets an approval for this transaction');
    const withDiffAddress = decodeFixture({
      ...baseInput,
      accesses: [
        ...(baseInput.accesses ?? []),
        {
          account: COBALT_SENDER,
          storageAccesses: [
            {
              account: COBALT_SENDER,
              slot: slot(0),
              isWrite: true,
              previousValue: slot(0),
              newValue: slot(1),
            },
          ],
        },
      ],
    });
    const safeChanges = withDiffAddress.result.stateChanges.find(
      change => change.address === CHECKSUM_SAFE
    );
    expect(safeChanges?.changes[0].description).toBe('Sets an approval for this transaction');
  });

  it('labels unpacked and packed dynamic array elements and clamps using observed array length', () => {
    const decoded = decodeFixture({
      accesses: [
        {
          account: PROTOCOL_ADDR,
          storageAccesses: [
            // Unchanged read-only length (13 entries packed 4 per slot -> slot 3 holds only index 12)
            {
              account: PROTOCOL_ADDR,
              slot: slot(1),
              isWrite: false,
              previousValue: slot(13),
              newValue: slot(13),
            },
            {
              account: PROTOCOL_ADDR,
              slot: offsetSlot(TIMESTAMPS_BASE, 1),
              isWrite: true,
              previousValue: slot(0),
              newValue: slot(1),
            },
            {
              account: PROTOCOL_ADDR,
              slot: offsetSlot(TIMESTAMPS_BASE, 3),
              isWrite: true,
              previousValue: slot(0),
              newValue: slot(1),
            },
            {
              account: PROTOCOL_ADDR,
              slot: offsetSlot(TIMESTAMPS_BASE, 32),
              isWrite: true,
              previousValue: slot(0),
              newValue: slot(1),
            },
            {
              account: PROTOCOL_ADDR,
              slot: offsetSlot(SCHEDULE_ID_BASE, 1),
              isWrite: true,
              previousValue: slot(0),
              newValue: slot(1),
            },
            {
              account: PROTOCOL_ADDR,
              slot: offsetSlot(SCHEDULE_ID_BASE, 13),
              isWrite: true,
              previousValue: slot(0),
              newValue: slot(1),
            },
          ],
        },
      ],
    });

    const byKey = new Map(decoded.result.stateChanges[0].changes.map(c => [c.key, c]));
    expect(byKey.get(offsetSlot(TIMESTAMPS_BASE, 1))?.description).toBe(
      '_timestamps[4..7]: L2 activation timestamps for these upgrade ids.'
    );
    expect(byKey.get(offsetSlot(TIMESTAMPS_BASE, 3))?.description).toBe(
      '_timestamps[12]: L2 activation timestamps for these upgrade ids.'
    );
    // Beyond maxSlots (32)
    expect(byKey.get(offsetSlot(TIMESTAMPS_BASE, 32))?.description).toBe('<<Summary>>');
    expect(byKey.get(offsetSlot(SCHEDULE_ID_BASE, 1))).toMatchObject({
      description: '_upgradeScheduleId[1]: schedule commitment hash-chain link.',
      allowDifference: false,
    });
    expect(byKey.get(offsetSlot(SCHEDULE_ID_BASE, 13))?.description).toBe(
      '_upgradeScheduleId[13]: schedule commitment hash-chain link.'
    );
  });

  it('ignores array element slots past the declared length', () => {
    const decoded = decodeFixture({
      accesses: [
        {
          account: PROTOCOL_ADDR,
          storageAccesses: [
            {
              account: PROTOCOL_ADDR,
              slot: slot(2),
              isWrite: false,
              previousValue: slot(3),
              newValue: slot(3),
            },
            {
              account: PROTOCOL_ADDR,
              slot: offsetSlot(SCHEDULE_ID_BASE, 7),
              isWrite: true,
              previousValue: slot(0),
              newValue: slot(1),
            },
          ],
        },
      ],
    });

    expect(decoded.result.stateChanges[0].changes[0].description).toBe('<<Summary>>');
  });

  it('falls back to placeholders without allowing differences and terminates on preimage cycles', () => {
    const a = slot(101);
    const b = slot(102);
    const decoded = decodeFixture({
      stateOverrides: [
        { contractAddress: SAFE_ADDR, overrides: [{ key: slot(99), value: slot(1) }] },
      ],
      accesses: [
        {
          account: SAFE_ADDR,
          storageAccesses: [
            {
              account: SAFE_ADDR,
              slot: slot(99),
              isWrite: true,
              previousValue: slot(0),
              newValue: slot(1),
            },
            {
              account: SAFE_ADDR,
              slot: a,
              isWrite: true,
              previousValue: slot(0),
              newValue: slot(1),
            },
          ],
        },
      ],
      preimages: [
        { slot: a, parent: b },
        { slot: b, parent: a },
      ],
    });

    expect(decoded.result.stateOverrides[0].overrides[0]).toMatchObject({
      description: '<<OverrideMeaning>>',
      allowDifference: false,
    });
    const byKey = new Map(decoded.result.stateChanges[0].changes.map(c => [c.key, c]));
    expect(byKey.get(slot(99))).toMatchObject({
      description: '<<Summary>>',
      allowDifference: false,
    });
    expect(byKey.get(a)?.description).toBe('<<Summary>>');
  });
});

describe('reverted access filtering', () => {
  it('skips reverted account and storage accesses without polluting observed slot values', () => {
    const decoded = decodeFixture({
      accesses: [
        {
          account: PROTOCOL_ADDR,
          reverted: false,
          storageAccesses: [
            {
              account: PROTOCOL_ADDR,
              slot: slot(1),
              isWrite: false,
              previousValue: slot(13),
              newValue: slot(13),
              reverted: false,
            },
            {
              account: PROTOCOL_ADDR,
              slot: offsetSlot(TIMESTAMPS_BASE, 3),
              isWrite: true,
              previousValue: slot(0),
              newValue: slot(1),
              reverted: false,
            },
            {
              account: PROTOCOL_ADDR,
              slot: slot(1),
              isWrite: true,
              previousValue: slot(13),
              newValue: slot(99),
              reverted: true,
            },
            {
              account: PROTOCOL_ADDR,
              slot: slot(5),
              isWrite: true,
              previousValue: slot(0),
              newValue: slot(42),
              reverted: true,
            },
          ],
        },
        {
          account: OTHER_ADDR,
          reverted: true,
          storageAccesses: [
            {
              account: PROTOCOL_ADDR,
              slot: slot(1),
              isWrite: true,
              previousValue: slot(13),
              newValue: slot(200),
              reverted: false,
            },
            {
              account: OTHER_ADDR,
              slot: slot(7),
              isWrite: true,
              previousValue: slot(0),
              newValue: slot(9),
              reverted: false,
            },
          ],
        },
      ],
    });

    expect(decoded.result.stateChanges).toHaveLength(1);
    expect(decoded.result.stateChanges[0].address.toLowerCase()).toBe(PROTOCOL_ADDR);
    expect(decoded.result.stateChanges[0].changes).toHaveLength(1);
    expect(decoded.result.stateChanges[0].changes[0]).toMatchObject({
      key: offsetSlot(TIMESTAMPS_BASE, 3),
      // Clamped to 12 (length 13), proving reverted writes of 99 and 200 did not pollute slotValues.
      description: '_timestamps[12]: L2 activation timestamps for these upgrade ids.',
    });
  });

  it('skips reverted account accesses in balance changes', () => {
    const decoded = decodeFixture({
      accesses: [
        {
          account: PROTOCOL_ADDR,
          kind: 0,
          oldBalance: BigInt(100),
          newBalance: BigInt(150),
          reverted: false,
        },
        {
          account: PROTOCOL_ADDR,
          kind: 0,
          oldBalance: BigInt(150),
          newBalance: BigInt(0),
          reverted: true,
        },
        {
          account: OTHER_ADDR,
          kind: 0,
          oldBalance: BigInt(500),
          newBalance: BigInt(1000),
          reverted: true,
        },
      ],
    });

    expect(decoded.result.balanceChanges).toHaveLength(1);
    expect(decoded.result.balanceChanges?.[0]).toMatchObject({
      address: PROTOCOL_ADDR,
      before: slot(100),
      after: slot(150),
    });
  });

  it('skips DelegateCall accesses, omits net-zero balances, and throws on negative initial balance', () => {
    const withDelegateCall = decodeFixture({
      accesses: [
        {
          account: PROTOCOL_ADDR,
          kind: 0,
          oldBalance: BigInt(100),
          newBalance: BigInt(150),
        },
        {
          account: PROTOCOL_ADDR,
          kind: 1, // DelegateCall
          oldBalance: BigInt(150),
          newBalance: BigInt(300),
        },
      ],
    });
    expect(withDelegateCall.result.balanceChanges).toHaveLength(1);
    expect(withDelegateCall.result.balanceChanges?.[0]).toMatchObject({
      address: PROTOCOL_ADDR,
      before: slot(100),
      after: slot(150),
    });

    const netZero = decodeFixture({
      accesses: [
        { account: PROTOCOL_ADDR, kind: 0, oldBalance: BigInt(100), newBalance: BigInt(150) },
        { account: PROTOCOL_ADDR, kind: 0, oldBalance: BigInt(150), newBalance: BigInt(100) },
      ],
    });
    expect(netZero.result.balanceChanges).toEqual([]);

    expect(() =>
      decodeFixture({
        accesses: [
          { account: PROTOCOL_ADDR, kind: 0, oldBalance: BigInt(0), newBalance: BigInt(100) },
          { account: PROTOCOL_ADDR, kind: 0, oldBalance: BigInt(0), newBalance: BigInt(50) },
        ],
      })
    ).toThrow(/Negative balance calculated/);
  });
});

describe('schema validation, ABI error context, merging, and deterministic sorting', () => {
  it('normalizes omitted, null, and empty safeTx variants and rejects malformed stateDiff.json fields', () => {
    const valid = buildStateDiffPayload();
    const baseOpts = {
      cmd: 'forge script Test',
      ledgerId: 0,
      rpcUrl: 'https://eth.example',
      chainId: '1',
      config: buildTestConfig(),
      sourcePath: '/tmp/stateDiff.json',
    };

    expect(decodeStateDiffFile(valid, baseOpts).safeTxTypedData).toBeUndefined();
    expect(decodeStateDiffFile({ ...valid, safeTx: '' }, baseOpts).safeTxTypedData).toBeUndefined();
    expect(
      decodeStateDiffFile({ ...valid, safeTx: null }, baseOpts).safeTxTypedData
    ).toBeUndefined();

    const badChecksumSafe = '0x9855054731540a48b28990b63dcf4f33d8ae46A1';
    for (const [patch, pattern] of [
      [{ targetSafe: 'bad' }, /Invalid stateDiff\.json at \/tmp\/stateDiff\.json:.*targetSafe/],
      [{ targetSafe: badChecksumSafe }, /Invalid stateDiff\.json.*targetSafe/],
      [{ stateDiff: '0x' }, /Invalid stateDiff\.json.*stateDiff/],
      [{ preimages: '0x' }, /Invalid stateDiff\.json.*preimages/],
      [{ overrides: '0x' }, /Invalid stateDiff\.json.*overrides/],
      [{ safeTx: '0x' }, /Invalid stateDiff\.json.*safeTx/],
      [{ safeTx: 123 }, /Invalid stateDiff\.json.*safeTx/],
      [{ safeTx: 'not-hex' }, /Invalid stateDiff\.json.*safeTx/],
      [{ safeTx: '0xabc' }, /Invalid stateDiff\.json.*safeTx/],
    ] as const) {
      expect(() => decodeStateDiffFile({ ...valid, ...patch }, baseOpts)).toThrow(pattern);
    }
    for (const badChainId of ['', '0', '01', '0x1', 'mainnet']) {
      expect(() => decodeStateDiffFile(valid, { ...baseOpts, chainId: badChainId })).toThrow(
        /Invalid chainId/
      );
    }
  });

  it('reports the failing field name and sourcePath on truncated or corrupt ABI payloads', () => {
    const valid = buildStateDiffPayload();
    const opts = {
      cmd: 'forge script Test',
      ledgerId: 0,
      rpcUrl: 'https://eth.example',
      chainId: '1',
      config: buildTestConfig(),
      sourcePath: '/tmp/stateDiff.json',
    };

    for (const field of ['overrides', 'stateDiff', 'preimages', 'safeTx'] as const) {
      expect(() => decodeStateDiffFile({ ...valid, [field]: '0xdeadbeef' }, opts)).toThrow(
        new RegExp(`Failed to decode stateDiff\\.json field "${field}" at /tmp/stateDiff\\.json:`)
      );
    }
  });

  it('merges duplicate contract override entries with last-write-wins semantics', () => {
    const decoded = decodeFixture({
      stateOverrides: [
        {
          contractAddress: SAFE_ADDR,
          overrides: [
            { key: slot(5), value: slot(1) },
            { key: slot(2), value: slot(10) },
          ],
        },
        {
          contractAddress: CHECKSUM_SAFE as Address,
          overrides: [
            { key: slot(5), value: slot(99) },
            { key: slot(3), value: slot(20) },
          ],
        },
      ],
    });

    expect(decoded.result.stateOverrides).toHaveLength(1);
    expect(decoded.result.stateOverrides[0].overrides.map(o => [o.key, o.value])).toEqual([
      [slot(2), slot(10)],
      [slot(3), slot(20)],
      [slot(5), slot(99)],
    ]);
  });

  it('sorts overrides, diffs, and balance changes deterministically by lowercase hex', () => {
    // EIP-55 checksums are ...00a0 (lowercase 'a') and ...00B0 (uppercase 'B'), so raw ASCII
    // order would put addrHigh before addrLow unless comparison lowercases first.
    const addrHigh: Address = '0x00000000000000000000000000000000000000b0';
    const addrLow: Address = '0x00000000000000000000000000000000000000a0';

    const decoded = decodeFixture({
      stateOverrides: [
        {
          contractAddress: addrHigh,
          overrides: [
            { key: slot(10), value: slot(1) },
            { key: slot(2), value: slot(2) },
          ],
        },
        {
          contractAddress: addrLow,
          overrides: [{ key: slot(3), value: slot(4) }],
        },
      ],
      accesses: [
        {
          account: addrHigh,
          oldBalance: BigInt(0),
          newBalance: BigInt(10),
          storageAccesses: [
            {
              account: addrHigh,
              slot: slot(10),
              isWrite: true,
              previousValue: slot(0),
              newValue: slot(1),
            },
            {
              account: addrHigh,
              slot: slot(2),
              isWrite: true,
              previousValue: slot(0),
              newValue: slot(1),
            },
          ],
        },
        {
          account: addrLow,
          oldBalance: BigInt(0),
          newBalance: BigInt(20),
          storageAccesses: [
            {
              account: addrLow,
              slot: slot(1),
              isWrite: true,
              previousValue: slot(0),
              newValue: slot(1),
            },
          ],
        },
      ],
    });

    expect(decoded.result.stateOverrides.map(o => o.address.toLowerCase())).toEqual([
      addrLow,
      addrHigh,
    ]);
    expect(decoded.result.stateOverrides[1]?.overrides.map(o => o.key)).toEqual([
      slot(2),
      slot(10),
    ]);
    expect(decoded.result.stateChanges.map(c => c.address.toLowerCase())).toEqual([
      addrLow,
      addrHigh,
    ]);
    expect(decoded.result.stateChanges[1]?.changes.map(c => c.key)).toEqual([slot(2), slot(10)]);
    expect(decoded.result.balanceChanges?.map(b => b.address.toLowerCase())).toEqual([
      addrLow,
      addrHigh,
    ]);
  });
});
