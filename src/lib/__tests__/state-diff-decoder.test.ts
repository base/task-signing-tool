import { describe, expect, it } from '@jest/globals';
import { type Address, encodeAbiParameters, type Hex } from 'viem';
import {
  AccountAccessKind,
  addressMappingSlot,
  arrayDataSlot,
  buildDiffsMap,
  buildParentMap,
  collectMappingKeys,
  compareLexically,
  convertDiffsToJSON,
  convertOverridesToJSON,
  decodeOverrides,
  decodePreimages,
  decodeStateDiff,
  extractBalanceChanges,
  getDomainAndMessageHashes,
  loadAndResolveConfig,
  resolveContractsConfig,
  resolveSlot,
  type ContractCfg,
  type SlotCfg,
} from '../state-diff-decoder';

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

describe('contracts.json schema validation and resolution', () => {
  it('validates and resolves the bundled contracts.json configuration', () => {
    const resolved = loadAndResolveConfig();
    expect(resolved.contracts['1']).toBeDefined();
    expect(resolved.contracts['1']['0x9855054731540a48b28990b63dcf4f33d8ae46a1']?.name).toBe(
      'CB Coordinator Safe - Mainnet'
    );
    expect(
      resolved.contracts['1']['0x9855054731540a48b28990b63dcf4f33d8ae46a1']?.slots[slot(5)]?.summary
    ).toBe('Increments the nonce');
  });

  it('normalizes uppercase contract addresses and slot keys to lowercase', () => {
    const upperAddr = '0xAABBCCDDEEFF00112233445566778899AABBCCDD';
    const upperSlot = `0x${'AB'.repeat(32)}`;
    const resolved = resolveContractsConfig({
      contracts: {
        '1': {
          [upperAddr]: {
            name: 'Example',
            slots: '{{storageLayouts.demo}}',
          },
        },
      },
      storageLayouts: {
        demo: {
          [upperSlot]: cfg('Demo slot'),
        },
      },
    });

    expect(
      resolved.contracts['1'][upperAddr.toLowerCase()]?.slots[upperSlot.toLowerCase()]
    ).toEqual(cfg('Demo slot'));
  });

  it('rejects malformed contracts config via Zod schema', () => {
    expect(() => resolveContractsConfig({ contracts: {}, storageLayouts: 'bad' })).toThrow();
    expect(() =>
      resolveContractsConfig({
        contracts: {
          'not-a-chain': {},
        },
        storageLayouts: {},
      })
    ).toThrow();
    expect(() =>
      resolveContractsConfig({
        contracts: {
          '1': {
            '0x1234': { name: 'BadAddress', slots: {} },
          },
        },
        storageLayouts: {},
      })
    ).toThrow();
    expect(() =>
      resolveContractsConfig({
        contracts: {
          '1': {
            '0x0000000000000000000000000000000000000001': {
              name: 'BadSlotKey',
              slots: { '0x1234': cfg('bad') },
            },
          },
        },
        storageLayouts: {},
      })
    ).toThrow();
  });

  it('rejects invalid template syntax, missing layouts, and prototype keys', () => {
    const addr = '0x0000000000000000000000000000000000000001';
    expect(() =>
      resolveContractsConfig({
        contracts: { '1': { [addr]: { name: 'A', slots: '{{other.foo}}' } } },
        storageLayouts: {},
      })
    ).toThrow(/Invalid slots reference/);

    expect(() =>
      resolveContractsConfig({
        contracts: { '1': { [addr]: { name: 'A', slots: '{{storageLayouts.missing}}' } } },
        storageLayouts: {},
      })
    ).toThrow(/Missing storageLayouts\.missing/);

    expect(() =>
      resolveContractsConfig({
        contracts: { '1': { [addr]: { name: 'A', slots: '{{storageLayouts.toString}}' } } },
        storageLayouts: {},
      })
    ).toThrow(/Missing storageLayouts\.toString/);
  });
});

describe('ABI decoding helpers', () => {
  it('round-trips overrides, stateDiff, and preimages', () => {
    const from: Address = '0x0000000000000000000000000000000000000001';
    const to: Address = '0x0000000000000000000000000000000000000002';

    const encodedOverrides = encodeAbiParameters(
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
          from,
          to,
          data: '0x1234',
          stateOverrides: [
            {
              contractAddress: to,
              overrides: [{ key: slot(5), value: slot(9) }],
            },
          ],
        },
      ]
    );
    const decodedOverrides = decodeOverrides(encodedOverrides);
    expect(decodedOverrides.from).toBe(from);
    expect(decodedOverrides.to).toBe(to);
    expect(decodedOverrides.stateOverrides[0]?.overrides[0]).toEqual({
      key: slot(5),
      value: slot(9),
    });

    const encodedStateDiff = encodeAbiParameters(
      [
        {
          type: 'tuple[]',
          components: [
            {
              name: 'chainInfo',
              type: 'tuple',
              components: [
                { name: 'forkId', type: 'uint256' },
                { name: 'chainId', type: 'uint256' },
              ],
            },
            { name: 'kind', type: 'uint8' },
            { name: 'account', type: 'address' },
            { name: 'accessor', type: 'address' },
            { name: 'initialized', type: 'bool' },
            { name: 'oldBalance', type: 'uint256' },
            { name: 'newBalance', type: 'uint256' },
            { name: 'deployedCode', type: 'bytes' },
            { name: 'value', type: 'uint256' },
            { name: 'data', type: 'bytes' },
            { name: 'reverted', type: 'bool' },
            {
              name: 'storageAccesses',
              type: 'tuple[]',
              components: [
                { name: 'account', type: 'address' },
                { name: 'slot', type: 'bytes32' },
                { name: 'isWrite', type: 'bool' },
                { name: 'previousValue', type: 'bytes32' },
                { name: 'newValue', type: 'bytes32' },
                { name: 'reverted', type: 'bool' },
              ],
            },
            { name: 'depth', type: 'uint64' },
            { name: 'oldNonce', type: 'uint64' },
            { name: 'newNonce', type: 'uint64' },
          ],
        },
      ],
      [
        [
          {
            chainInfo: { forkId: BigInt(0), chainId: BigInt(1) },
            kind: AccountAccessKind.Call,
            account: to,
            accessor: from,
            initialized: true,
            oldBalance: BigInt(10),
            newBalance: BigInt(25),
            deployedCode: '0x',
            value: BigInt(15),
            data: '0x',
            reverted: false,
            storageAccesses: [
              {
                account: to,
                slot: slot(5),
                isWrite: true,
                previousValue: slot(1),
                newValue: slot(2),
                reverted: false,
              },
            ],
            depth: BigInt(0),
            oldNonce: BigInt(0),
            newNonce: BigInt(1),
          },
        ],
      ]
    );
    const decodedDiff = decodeStateDiff(encodedStateDiff);
    expect(decodedDiff).toHaveLength(1);
    expect(decodedDiff[0]?.kind).toBe(AccountAccessKind.Call);
    expect(decodedDiff[0]?.storageAccesses[0]?.slot).toBe(slot(5));

    const encodedPreimages = encodeAbiParameters(
      [
        {
          type: 'tuple[]',
          components: [
            { name: 'slot', type: 'bytes32' },
            { name: 'parent', type: 'bytes32' },
            { name: 'key', type: 'bytes32' },
          ],
        },
      ],
      [[{ slot: slot(99), parent: slot(8), key: slot(1) }]]
    );
    const preimages = decodePreimages(encodedPreimages);
    expect(buildParentMap(preimages).get(slot(99))).toBe(slot(8));
  });
});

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

describe('state diff descriptions and deterministic lexical sorting', () => {
  it('uses unchanged array lengths observed during the simulation', () => {
    const address = '0x0000000000000000000000000000000000000001';
    const diffs = Array.from(
      buildDiffsMap([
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

    const [stateChange] = convertDiffsToJSON(
      { contracts: { '1': { [address]: protocolVersions } } },
      '1',
      diffs,
      new Map()
    );

    expect(stateChange.changes[0].description).toBe(
      '_timestamps[12]: L2 activation timestamps for these upgrade ids.'
    );
  });

  it('sorts overrides, diffs, and balance changes deterministically by lowercase hex', () => {
    expect(compareLexically('a', 'b')).toBe(-1);
    expect(compareLexically('b', 'a')).toBe(1);
    expect(compareLexically('a', 'a')).toBe(0);

    // Addresses whose checksummed casing differs from lowercase lexical order:
    // 0x0a... < 0x0b... in lowercase hex even though EIP-55 may uppercase one letter.
    const addrHigh = '0x00000000000000000000000000000000000000bb';
    const addrLow = '0x00000000000000000000000000000000000000aa';

    const overrides = convertOverridesToJSON(
      { contracts: {} },
      '1',
      [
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
      new Map()
    );
    expect(overrides.map(o => o.address.toLowerCase())).toEqual([addrLow, addrHigh]);
    expect(overrides[1]?.overrides.map(o => o.key)).toEqual([slot(2), slot(10)]);

    const diffs = Array.from(
      buildDiffsMap([
        {
          reverted: false,
          storageAccesses: [
            {
              account: addrHigh,
              slot: slot(10),
              isWrite: true,
              previousValue: slot(0),
              newValue: slot(1),
              reverted: false,
            },
            {
              account: addrHigh,
              slot: slot(2),
              isWrite: true,
              previousValue: slot(0),
              newValue: slot(1),
              reverted: false,
            },
            {
              account: addrLow,
              slot: slot(1),
              isWrite: true,
              previousValue: slot(0),
              newValue: slot(1),
              reverted: false,
            },
          ],
        },
      ]).values()
    );
    const changes = convertDiffsToJSON({ contracts: {} }, '1', diffs, new Map());
    expect(changes.map(c => c.address.toLowerCase())).toEqual([addrLow, addrHigh]);
    expect(changes[1]?.changes.map(c => c.key)).toEqual([slot(2), slot(10)]);

    const balances = extractBalanceChanges({ contracts: {} }, '1', [
      {
        account: addrHigh,
        kind: AccountAccessKind.Call,
        oldBalance: BigInt(0),
        newBalance: BigInt(10),
        reverted: false,
      },
      {
        account: addrLow,
        kind: AccountAccessKind.Call,
        oldBalance: BigInt(0),
        newBalance: BigInt(20),
        reverted: false,
      },
    ]);
    expect(balances.map(b => b.address.toLowerCase())).toEqual([addrLow, addrHigh]);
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

describe('reverted access filtering and AccountAccessKind handling', () => {
  const address = '0x0000000000000000000000000000000000000001';
  const otherAddress = '0x0000000000000000000000000000000000000002';

  it('skips reverted account and storage accesses in buildDiffsMap without polluting slotValues', () => {
    const diffs = buildDiffsMap([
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

  it('skips reverted and DelegateCall account accesses in extractBalanceChanges', () => {
    const changes = extractBalanceChanges({ contracts: {} }, '1', [
      {
        account: address,
        kind: AccountAccessKind.Call,
        oldBalance: BigInt(100),
        newBalance: BigInt(150),
        reverted: false,
      },
      {
        account: address,
        kind: AccountAccessKind.DelegateCall,
        oldBalance: BigInt(150),
        newBalance: BigInt(300),
        reverted: false,
      },
      {
        account: address,
        kind: AccountAccessKind.Call,
        oldBalance: BigInt(150),
        newBalance: BigInt(0),
        reverted: true,
      },
      {
        account: otherAddress,
        kind: AccountAccessKind.Call,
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
  const domain = 'a1'.repeat(32);
  const message = 'B2'.repeat(32);

  it('parses a valid 0x1901-prefixed EIP-712 payload', () => {
    expect(getDomainAndMessageHashes(`  0x1901${domain}${message}\n`)).toEqual({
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
    expect(() => getDomainAndMessageHashes(input)).toThrow(pattern);
  });
});
