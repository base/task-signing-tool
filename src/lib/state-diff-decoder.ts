import {
  decodeAbiParameters,
  encodeAbiParameters,
  getAddress,
  keccak256,
  type Address,
  type Hex,
} from 'viem';
import { z } from 'zod';
import { AddressSchema } from './config-schemas';
import {
  isValidChainId,
  loadBundledContractsConfig,
  lookupContract,
  resolveContractsConfig,
  type ContractCfg,
  type ResolvedContractsConfig,
  type SlotCfg,
} from './contracts-config';
import { buildSafeTxTypedData, SafeTxDecodeError, type SafeTxTypedData } from './safe-typed-data';
import type { BalanceChange, StateChange, StateOverride, TaskConfig } from './types/index';

export { resolveContractsConfig, type ResolvedContractsConfig };

// Mirrors Foundry's `VmSafe.AccountAccessKind.DelegateCall` (`forge-std/src/Vm.sol`).
const DELEGATE_CALL_ACCESS_KIND = 1;

type StorageOverrideDecoded = { key: Hex; value: Hex };
type StateOverrideDecoded = {
  contractAddress: string;
  overrides: readonly StorageOverrideDecoded[];
};
type PayloadDecoded = {
  from: Address;
  to: Address;
  data: Hex;
  stateOverrides: readonly StateOverrideDecoded[];
};

type VmSafeStorageAccess = {
  account: string;
  slot: Hex;
  isWrite: boolean;
  previousValue: Hex;
  newValue: Hex;
  reverted: boolean;
};

type VmSafeAccountAccess = {
  chainInfo: { forkId: bigint; chainId: bigint };
  kind: number;
  account: string;
  accessor: string;
  initialized: boolean;
  oldBalance: bigint;
  newBalance: bigint;
  deployedCode: Hex;
  value: bigint;
  data: Hex;
  reverted: boolean;
  storageAccesses: readonly VmSafeStorageAccess[];
  depth: bigint;
  oldNonce: bigint;
  newNonce: bigint;
};

type ParentPreimage = { slot: Hex; parent: Hex; key: Hex };
type AccountStorageDiff = {
  address: string;
  storageDiffs: Map<string, { key: Hex; before: Hex; after: Hex }>;
  slotValues: Map<Hex, Hex>;
};

const NON_EMPTY_HEX_BYTES_REGEX = /^0x(?:[0-9a-fA-F]{2})+$/;

const NonEmptyHexBytesSchema = z
  .string()
  .regex(NON_EMPTY_HEX_BYTES_REGEX, 'must be a non-empty 0x-prefixed hex byte string')
  .transform(val => val as Hex);

const StateDiffFileSchema = z.object({
  targetSafe: AddressSchema,
  dataToSign: z.string().transform((val, ctx) => {
    try {
      return getDomainAndMessageHashes(val);
    } catch (err) {
      ctx.addIssue({
        code: 'custom',
        message: err instanceof Error ? err.message : String(err),
      });
      return z.NEVER;
    }
  }),
  stateDiff: NonEmptyHexBytesSchema,
  preimages: NonEmptyHexBytesSchema,
  overrides: NonEmptyHexBytesSchema,
  // Optional hex-encoded ABI SafeTx struct for targetSafe; needed for Trezor (full EIP-712) signing.
  // Omitted, null, and "" normalize to undefined; empty bytes "0x" and invalid hex are rejected.
  safeTx: z
    .union([z.literal(''), NonEmptyHexBytesSchema], {
      error: 'must be a non-empty 0x-prefixed hex byte string',
    })
    .nullish()
    .transform((val): Hex | undefined => (val ? val : undefined)),
});

// Extra context used to resolve slots that are derived rather than declared.
type SlotResolutionCtx = {
  // Candidate keys for an address-keyed mapping whose preimage Foundry did not record.
  mappingKeys?: readonly Address[];
  // Post-state value of each changed slot on the same contract, used to bound array indices.
  slotValues?: Map<Hex, Hex>;
};

export type DecodeStateDiffOptions = {
  cmd: string;
  ledgerId: number;
  rpcUrl: string;
  chainId: string;
  config?: ResolvedContractsConfig;
  sourcePath?: string;
};

export type DecodedStateDiffResult = {
  result: TaskConfig;
  safeTxTypedData?: SafeTxTypedData;
};

/**
 * Locale-independent UTF-16 code-unit lexical comparator for deterministic output sorting.
 */
function compareLexically(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function normalize32(h: string): Hex {
  const v = (h || '').toLowerCase();
  const body = v.startsWith('0x') ? v.slice(2) : v;
  return ('0x' + body.padStart(64, '0')) as Hex;
}

function equalHex(a: string, b: string): boolean {
  return normalize32(a) === normalize32(b);
}

function bigintToHex(value: bigint): Hex {
  if (value < BigInt(0)) throw new Error('Negative bigint cannot be converted to hex');
  return ('0x' + value.toString(16)) as Hex;
}

function getDomainAndMessageHashes(dataToSign: string): { domainHash: Hex; messageHash: Hex } {
  const v = dataToSign.trim();
  if (!v.startsWith('0x1901')) {
    throw new Error('must start with EIP-712 prefix 0x1901');
  }
  const hex = v.slice(6);
  if (hex.length !== 128) {
    throw new Error(
      `expected 64 bytes (128 hex chars) for domain and message hashes after 0x1901, got ${hex.length} chars`
    );
  }
  if (!/^[0-9a-fA-F]{128}$/.test(hex)) {
    throw new Error('contains non-hex characters after 0x1901');
  }
  const domainHash = ('0x' + hex.slice(0, 64)) as Hex;
  const messageHash = ('0x' + hex.slice(64, 128)) as Hex;
  return { domainHash, messageHash };
}

function decodeOverrides(encoded: Hex): PayloadDecoded {
  const [tuple] = decodeAbiParameters(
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
    encoded
  );
  return tuple;
}

function decodeStateDiff(encoded: Hex): readonly VmSafeAccountAccess[] {
  const [accesses] = decodeAbiParameters(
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
    encoded
  );

  return accesses;
}

function decodePreimages(encoded: Hex): readonly ParentPreimage[] {
  const [arr] = decodeAbiParameters(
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
    encoded
  );
  return arr;
}

function buildParentMap(decodedPreimages: readonly ParentPreimage[]): Map<Hex, Hex> {
  const parentMap = new Map<Hex, Hex>();
  for (const p of decodedPreimages) {
    parentMap.set(normalize32(p.slot), normalize32(p.parent));
  }
  return parentMap;
}

function buildDiffsMap(
  decoded: readonly Pick<VmSafeAccountAccess, 'storageAccesses' | 'reverted'>[]
): Map<string, AccountStorageDiff> {
  const diffs = new Map<string, AccountStorageDiff>();
  const observedSlotValues = new Map<string, Map<Hex, Hex>>();
  for (const d of decoded) {
    if (d.reverted) continue;
    for (const a of d.storageAccesses) {
      if (a.reverted) continue;
      const addr = a.account.toLowerCase();
      const slot = normalize32(a.slot);
      let slotValues = observedSlotValues.get(addr);
      if (!slotValues) {
        slotValues = new Map();
        observedSlotValues.set(addr, slotValues);
      }
      slotValues.set(slot, normalize32(a.newValue));
      if (!a.isWrite) continue;

      let acct = diffs.get(addr);
      if (!acct) {
        acct = { address: addr, storageDiffs: new Map(), slotValues };
        diffs.set(addr, acct);
      }
      const existing = acct.storageDiffs.get(slot) || {
        key: slot,
        before: normalize32(a.previousValue),
        after: normalize32(a.previousValue),
      };
      existing.after = normalize32(a.newValue);
      if (equalHex(existing.before, existing.after)) {
        acct.storageDiffs.delete(slot);
      } else {
        acct.storageDiffs.set(slot, existing);
      }
      if (acct.storageDiffs.size === 0) diffs.delete(addr);
    }
  }
  return diffs;
}

function convertOverridesToJSON(
  cfg: ResolvedContractsConfig,
  chainId: string,
  overrides: readonly StateOverrideDecoded[],
  parentMap: Map<Hex, Hex>,
  mappingKeys: readonly Address[] = []
): StateOverride[] {
  const result: StateOverride[] = [];
  const sortedOverrides = [...overrides].sort((a, b) =>
    compareLexically(a.contractAddress.toLowerCase(), b.contractAddress.toLowerCase())
  );

  // Phase 1: aggregate storage slots by address, merging duplicates
  const aggregated = new Map<
    string,
    {
      contract: ContractCfg | undefined;
      name: string;
      storageMap: Map<Hex, { key: Hex; value: Hex }>;
    }
  >();
  for (const o of sortedOverrides) {
    const addrLower = o.contractAddress.toLowerCase();
    let entry = aggregated.get(addrLower);
    if (!entry) {
      const contract = lookupContract(cfg, chainId, addrLower);
      entry = { contract, name: contract?.name ?? '<<ContractName>>', storageMap: new Map() };
      aggregated.set(addrLower, entry);
    }
    for (const s of o.overrides) {
      const key = normalize32(s.key);
      entry.storageMap.set(key, { key, value: normalize32(s.value) });
    }
  }

  // Phase 2: emit result, sorted by address (order preserved from sorted input)
  for (const [addrLower, { contract, name, storageMap }] of aggregated) {
    const sortedStorage = Array.from(storageMap.values()).sort((a, b) =>
      compareLexically(a.key, b.key)
    );
    const slotValues = new Map(sortedStorage.map(s => [s.key, s.value]));
    const jsonOverrides = sortedStorage.map(s => {
      const slotCfg = resolveSlot(contract, s.key, parentMap, { mappingKeys, slotValues });
      return {
        key: s.key,
        value: s.value,
        description: slotCfg.overrideMeaning,
        allowDifference: slotCfg.allowOverrideDifference,
      };
    });
    result.push({ name, address: getAddress(addrLower), overrides: jsonOverrides });
  }
  return result;
}

function convertDiffsToJSON(
  cfg: ResolvedContractsConfig,
  chainId: string,
  diffs: AccountStorageDiff[],
  parentMap: Map<Hex, Hex>,
  mappingKeys: readonly Address[] = []
): StateChange[] {
  const result: StateChange[] = [];
  const sortedDiffs = [...diffs].sort((a, b) =>
    compareLexically(a.address.toLowerCase(), b.address.toLowerCase())
  );
  for (const d of sortedDiffs) {
    const addrLower = d.address.toLowerCase();
    const contract = lookupContract(cfg, chainId, addrLower);
    const name = contract?.name ?? '<<ContractName>>';
    const storageArray = Array.from(d.storageDiffs.values());
    storageArray.sort((a, b) => compareLexically(a.key, b.key));
    const changes = storageArray.map(s => {
      const slotCfg = resolveSlot(contract, s.key, parentMap, {
        mappingKeys,
        slotValues: d.slotValues,
      });
      return {
        key: s.key,
        before: s.before,
        after: s.after,
        description: slotCfg.summary,
        allowDifference: slotCfg.allowDifference,
      };
    });
    if (changes.length > 0) result.push({ name, address: getAddress(addrLower), changes });
  }
  return result;
}

function extractBalanceChanges(
  cfg: ResolvedContractsConfig,
  chainId: string,
  decoded: readonly Pick<
    VmSafeAccountAccess,
    'account' | 'kind' | 'oldBalance' | 'newBalance' | 'reverted'
  >[]
): BalanceChange[] {
  type BalanceAccumulator = {
    delta: bigint;
    lastNew: bigint;
  };

  const accMap = new Map<string, BalanceAccumulator>();

  for (const access of decoded) {
    if (access.reverted) continue;
    const delta = access.newBalance - access.oldBalance;
    // Skip DelegateCall accesses: DELEGATECALL inherits msg.value without transferring ETH.
    if (delta === BigInt(0) || access.kind === DELEGATE_CALL_ACCESS_KIND) continue;
    const addr = access.account.toLowerCase();
    const existing = accMap.get(addr);
    if (!existing) {
      accMap.set(addr, { delta, lastNew: access.newBalance });
    } else {
      existing.delta += delta;
      existing.lastNew = access.newBalance;
    }
  }

  const result: BalanceChange[] = [];

  for (const [addr, value] of accMap) {
    if (value.delta === BigInt(0)) continue;
    const contract = lookupContract(cfg, chainId, addr);
    const name = contract?.name ?? '<<ContractName>>';
    const after = value.lastNew;
    const before = after - value.delta;
    if (before < BigInt(0)) {
      throw new Error(`Negative balance calculated for ${addr}`);
    }
    const beforeHex = normalize32(bigintToHex(before));
    const afterHex = normalize32(bigintToHex(after));
    result.push({
      name,
      address: getAddress(addr),
      field: 'ETH Balance (wei)',
      before: beforeHex,
      after: afterHex,
      description: 'ETH balance change for this account',
      allowDifference: false,
    });
  }

  result.sort((a, b) => compareLexically(a.address.toLowerCase(), b.address.toLowerCase()));
  return result;
}

// Slot holding element 0 of the dynamic array whose length lives at `baseSlot`. Solidity
// stores element `i` at this value plus `i`.
function arrayDataSlot(baseSlot: Hex): Hex {
  return keccak256(normalize32(baseSlot));
}

// Slot holding `mapping[key]` for a mapping declared at `baseSlot`, matching Solidity's
// `keccak256(abi.encode(key, baseSlot))`.
function addressMappingSlot(key: Address, baseSlot: Hex): Hex {
  return keccak256(
    encodeAbiParameters([{ type: 'address' }, { type: 'bytes32' }], [key, normalize32(baseSlot)])
  );
}

// Recovers the parent of an intermediate mapping slot that Foundry did not record.
//
// `vm.getMappingKeyAndParentOf` only reports preimages for slots the simulation actually touched.
// In a nested mapping such as a Safe's `approvedHashes[owner][hash]`, only the fully derived slot
// is accessed, so the `keccak256(owner . baseSlot)` link joining it to the declared base slot is
// never recorded and the walk stops one hop short. Each candidate here is confirmed by an exact
// hash match, so a hit is a proof rather than a guess.
function deriveMappingParent(
  contract: ContractCfg | undefined,
  slot: Hex,
  mappingKeys: readonly Address[] | undefined
): Hex | undefined {
  if (!contract || !mappingKeys?.length) return undefined;
  for (const base of contract.slots.keys()) {
    for (const key of mappingKeys) {
      if (addressMappingSlot(key, base) === slot) return base;
    }
  }
  return undefined;
}

// Resolves a dynamic array element slot against the `elements` descriptor on its base slot.
//
// Element `i` of an array whose length lives at slot `p` sits at `keccak256(p) + i`, an offset
// from a hash rather than the hash of a preimage, so Foundry cannot report it and `parentMap`
// never contains it. A known length bounds the index range, which matters for a packed array
// whose final slot is only partly filled.
function resolveArrayElement(
  contract: ContractCfg | undefined,
  slot: Hex,
  slotValues: Map<Hex, Hex> | undefined
): SlotCfg | undefined {
  if (!contract) return undefined;
  const target = BigInt(slot);

  for (const [base, cfg] of contract.slots) {
    const elements = cfg.elements;
    if (!elements) continue;

    const offset = target - BigInt(arrayDataSlot(base));
    if (offset < BigInt(0) || offset >= BigInt(elements.maxSlots)) continue;

    const perSlot = BigInt(elements.perSlot ?? 1);
    const first = offset * perSlot;
    let last = first + perSlot - BigInt(1);

    const declaredLength = slotValues?.get(base);
    if (declaredLength !== undefined) {
      const length = BigInt(declaredLength);
      if (first >= length) continue;
      if (last >= length) last = length - BigInt(1);
    }

    const index = first === last ? `${first}` : `${first}..${last}`;
    return {
      summary: `${elements.label}[${index}]: ${elements.summary}`,
      overrideMeaning: '',
      allowDifference: elements.allowDifference ?? false,
      allowOverrideDifference: false,
    };
  }
  return undefined;
}

// Resolves the config describing `slot`: declared directly, reached by walking mapping
// preimages, or derived as a dynamic array element. Falls back to placeholders the task author
// is expected to fill in.
function resolveSlot(
  contract: ContractCfg | undefined,
  slot: Hex,
  parentMap: Map<Hex, Hex>,
  ctx: SlotResolutionCtx = {}
): SlotCfg {
  // `seen` guards against a preimage list describing a cycle; preimages come from the
  // simulated task and are not trusted input.
  let current = slot;
  const seen = new Set<Hex>();
  while (!seen.has(current)) {
    seen.add(current);
    const found = contract?.slots.get(current);
    if (found) return found;
    const parent =
      parentMap.get(current) ?? deriveMappingParent(contract, current, ctx.mappingKeys);
    if (!parent) break;
    current = parent;
  }

  return (
    resolveArrayElement(contract, slot, ctx.slotValues) ?? {
      summary: '<<Summary>>',
      overrideMeaning: '<<OverrideMeaning>>',
      allowDifference: false,
      allowOverrideDifference: false,
    }
  );
}

// Addresses in this simulation that may be keys of an address-keyed mapping.
function collectMappingKeys(
  payload: Pick<PayloadDecoded, 'from' | 'to' | 'stateOverrides'>,
  diffs: Array<{ address: string }>
): Address[] {
  const keys = new Set<Address>();
  keys.add(getAddress(payload.from));
  keys.add(getAddress(payload.to));
  for (const d of diffs) keys.add(getAddress(d.address));
  for (const o of payload.stateOverrides) keys.add(getAddress(o.contractAddress));
  return Array.from(keys);
}

function decodeAbiField<T>(
  field: 'overrides' | 'stateDiff' | 'preimages',
  decode: () => T,
  location: string
): T {
  try {
    return decode();
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to decode stateDiff.json field "${field}"${location}: ${detail}`, {
      cause: err,
    });
  }
}

export function decodeStateDiffFile(
  raw: unknown,
  options: DecodeStateDiffOptions
): DecodedStateDiffResult {
  if (!isValidChainId(options.chainId)) {
    throw new Error(
      `Invalid chainId "${options.chainId}": must be a positive uint256 decimal string without leading zeros`
    );
  }
  const location = options.sourcePath ? ` at ${options.sourcePath}` : '';
  const validated = StateDiffFileSchema.safeParse(raw);
  if (!validated.success) {
    const details = validated.error.issues
      .map(issue => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid stateDiff.json${location}: ${details}`, { cause: validated.error });
  }

  const parsed = validated.data;
  const { domainHash, messageHash } = parsed.dataToSign;
  const payload = decodeAbiField('overrides', () => decodeOverrides(parsed.overrides), location);
  const decodedDiff = decodeAbiField(
    'stateDiff',
    () => decodeStateDiff(parsed.stateDiff),
    location
  );
  const parentMap = buildParentMap(
    decodeAbiField('preimages', () => decodePreimages(parsed.preimages), location)
  );
  const config = options.config ?? loadBundledContractsConfig();
  const diffs = Array.from(buildDiffsMap(decodedDiff).values());
  const balanceChanges = extractBalanceChanges(config, options.chainId, decodedDiff);
  const mappingKeys = collectMappingKeys(payload, diffs);

  const result: TaskConfig = {
    cmd: options.cmd,
    ledgerId: options.ledgerId,
    rpcUrl: options.rpcUrl,
    expectedDomainAndMessageHashes: {
      address: parsed.targetSafe,
      domainHash,
      messageHash,
    },
    stateOverrides: convertOverridesToJSON(
      config,
      options.chainId,
      payload.stateOverrides,
      parentMap,
      mappingKeys
    ),
    stateChanges: convertDiffsToJSON(config, options.chainId, diffs, parentMap, mappingKeys),
    balanceChanges,
  };

  const encodedSafeTx = parsed.safeTx;
  let safeTxTypedData: SafeTxTypedData | undefined;
  if (encodedSafeTx) {
    try {
      safeTxTypedData = buildSafeTxTypedData({
        encodedSafeTx,
        safe: parsed.targetSafe,
        chainId: options.chainId,
        domainHash,
        messageHash,
      });
    } catch (err: unknown) {
      if (err instanceof SafeTxDecodeError) {
        throw new Error(
          `Failed to decode stateDiff.json field "safeTx"${location}: ${err.message}`,
          { cause: err.cause ?? err }
        );
      }
      throw err;
    }
  }

  return { result, safeTxTypedData };
}
