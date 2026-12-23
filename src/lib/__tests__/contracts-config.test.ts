import { describe, expect, it } from '@jest/globals';
import { maxUint256, type Address, type Hex } from 'viem';
import {
  loadBundledContractsConfig,
  lookupContract,
  resolveContractsConfig,
} from '../contracts-config';

const PROTOCOL_ADDR: Address = '0x0000000000000000000000000000000000000001';
const slot = (n: number): Hex => `0x${n.toString(16).padStart(64, '0')}` as Hex;
const slotCfg = (summary: string) => ({
  summary,
  overrideMeaning: '',
  allowDifference: false,
  allowOverrideDifference: false,
});

describe('contracts-config', () => {
  it('loads and validates the bundled contracts.json', () => {
    const config = loadBundledContractsConfig();
    const safe = lookupContract(config, '1', '0x9855054731540A48b28990B63DcF4f33d8AE46A1');

    expect(safe?.name).toBe('CB Coordinator Safe - Mainnet');
    expect(safe?.slots.get(slot(5))?.summary).toBe('Increments the nonce');
  });

  it('normalizes checksummed contract addresses and uppercase slot keys into ReadonlyMaps', () => {
    const mixedCaseAddr = '0xAAbbCCDdeEFf00112233445566778899aABBcCDd' as Address;
    const upperSlot = `0x${'AB'.repeat(32)}` as Hex;
    const config = resolveContractsConfig({
      contracts: {
        '1': {
          [mixedCaseAddr]: { name: 'Example', slots: '{{storageLayouts.demo}}' },
        },
      },
      storageLayouts: {
        demo: { [upperSlot]: slotCfg('Demo slot') },
      },
    });

    const contract = lookupContract(config, '1', mixedCaseAddr.toLowerCase());
    expect(contract?.name).toBe('Example');
    expect(contract?.slots.get(upperSlot.toLowerCase() as Hex)?.summary).toBe('Demo slot');
    expect(lookupContract(config, '1', 'toString')).toBeUndefined();
    expect(contract?.slots.get('toString' as Hex)).toBeUndefined();
  });

  it('rejects malformed config, non-canonical chain IDs, bad keys, and formats readable errors', () => {
    expect(() => resolveContractsConfig({ contracts: {}, storageLayouts: 'bad' })).toThrow(
      /^Invalid contracts\.json: storageLayouts:/
    );

    for (const badChainId of ['not-a-chain', '0', '01', (maxUint256 + BigInt(1)).toString()]) {
      expect(() =>
        resolveContractsConfig({ contracts: { [badChainId]: {} }, storageLayouts: {} })
      ).toThrow(/^Invalid contracts\.json: contracts\..*: Chain ID/);
    }

    for (const badAddress of ['0x1234', '0x9855054731540a48b28990b63dcf4f33d8ae46A1']) {
      expect(() =>
        resolveContractsConfig({
          contracts: { '1': { [badAddress]: { name: 'BadAddress', slots: {} } } },
          storageLayouts: {},
        })
      ).toThrow(/^Invalid contracts\.json: contracts\.1\..*: Contract address/);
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
    ).toThrow(/^Invalid contracts\.json: contracts\.1\..*\.slots\.0x1234: Slot key/);

    expect(() =>
      resolveContractsConfig({
        contracts: { '1': { [PROTOCOL_ADDR]: { name: 'BadSlotsType', slots: 123 } } },
        storageLayouts: {},
      })
    ).toThrow(
      /^Invalid contracts\.json: contracts\.1\..*\.slots: Expected a "\{\{storageLayouts\.<name>\}\}" reference or a slot map object$/
    );

    expect(() =>
      resolveContractsConfig({
        contracts: { '1': { [PROTOCOL_ADDR]: { name: 'NullSlots', slots: null } } },
        storageLayouts: {},
      })
    ).toThrow(
      /^Invalid contracts\.json: contracts\.1\..*\.slots: Expected a "\{\{storageLayouts\.<name>\}\}" reference or a slot map object$/
    );

    expect(() =>
      resolveContractsConfig({
        contracts: {
          '1': {
            [PROTOCOL_ADDR]: {
              name: 'BadSlotField',
              slots: { [slot(1)]: { ...slotCfg('bad'), summary: 123 } },
            },
          },
        },
        storageLayouts: {},
      })
    ).toThrow(
      new RegExp(`^Invalid contracts\\.json: contracts\\.1\\..*\\.slots\\.${slot(1)}\\.summary:`)
    );
  });

  it('rejects invalid layout references, missing layouts, unknown keys, and case collisions', () => {
    const addrLower = '0x00000000000000000000000000000000000000aa';
    const addrUpper = '0x00000000000000000000000000000000000000AA';

    expect(() =>
      resolveContractsConfig({
        contracts: { '1': { [PROTOCOL_ADDR]: { name: 'A', slots: '{{other.foo}}' } } },
        storageLayouts: {},
      })
    ).toThrow(/Invalid slots reference/);

    for (const missingLayout of ['missing', 'toString', '__proto__']) {
      expect(() =>
        resolveContractsConfig({
          contracts: {
            '1': { [PROTOCOL_ADDR]: { name: 'A', slots: `{{storageLayouts.${missingLayout}}}` } },
          },
          storageLayouts: {},
        })
      ).toThrow(new RegExp(`Missing storageLayouts\\.${missingLayout}`));
    }

    expect(() =>
      resolveContractsConfig({
        contracts: {},
        storageLayouts: { 'bad}}name': {} },
      })
    ).toThrow(/Layout name/);

    expect(() =>
      resolveContractsConfig({
        contracts: {},
        storageLayouts: { demo: { [slot(1)]: { ...slotCfg('typo'), allowDifferences: true } } },
      })
    ).toThrow(/Unrecognized key/);

    expect(() =>
      resolveContractsConfig({ contracts: {}, storageLayouts: {}, extraRootKey: true })
    ).toThrow(/Unrecognized key/);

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
});
