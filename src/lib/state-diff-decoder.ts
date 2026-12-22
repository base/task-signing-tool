import {
  decodeAbiParameters,
  encodeAbiParameters,
  getAddress,
  keccak256,
  type Address,
  type Hex,
} from 'viem';
import contractsCfg from './config/contracts.json';
import { buildSafeTxTypedData, type SafeTxTypedData } from './safe-typed-data';
import type { BalanceChange, StateChange, StateOverride, TaskConfig } from './types/index';

type ParsedInput = {
  targetSafe: string;
  dataToSign: string; // EIP-712 0x1901 + domain(32B) + message(32B)
  stateDiff: string; // hex-encoded ABI tuple[]
  preimages: string; // hex-encoded ABI tuple[]
  overrides: string; // hex-encoded ABI tuple
  // Optional hex-encoded ABI SafeTx struct for targetSafe; needed for Trezor (full EIP-712) signing.
  safeTx?: string;
};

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

// Elements of a dynamic array, declared on the slot holding the array's length. Foundry only
// records mapping preimages, so element slots never appear in `parentMap` and are derived from
// the base slot instead.
type SlotElementsCfg = {
  // Variable name used to label the resolved index, e.g. `_timestamps[3]`.
  label: string;
  // Clause appended after the label to describe what an element holds.
  summary: string;
  // Number of element slots to recognise, starting at `keccak256(baseSlot)`.
  maxSlots: number;
  // Elements packed into each 32-byte slot. Defaults to one element per slot.
  perSlot?: number;
  allowDifference?: boolean;
};
type SlotCfg = {
  summary: string;
  overrideMeaning: string;
  allowDifference: boolean;
  allowOverrideDifference: boolean;
  elements?: SlotElementsCfg;
};
type ContractCfg = { readonly name: string; readonly slots: Readonly<Record<string, SlotCfg>> };
type RawContractCfg = { name: string; slots?: string | Record<string, SlotCfg> };

// Extra context used to resolve slots that are derived rather than declared.
type SlotResolutionCtx = {
  // Candidate keys for an address-keyed mapping whose preimage Foundry did not record.
  mappingKeys?: readonly Address[];
  // Post-state value of each changed slot on the same contract, used to bound array indices.
  slotValues?: Map<Hex, Hex>;
};

declare const resolvedContractsConfigBrand: unique symbol;

type InternalResolvedContractsConfig = {
  readonly [resolvedContractsConfigBrand]: true;
  readonly contracts: Readonly<Record<string, Readonly<Record<string, ContractCfg>>>>;
};

export type ResolvedContractsConfig = {
  readonly [resolvedContractsConfigBrand]: true;
};

export type DecodeStateDiffOptions = {
  cmd: string;
  ledgerId: number;
  rpcUrl: string;
  chainId: string;
  config?: ResolvedContractsConfig;
};

export type DecodedStateDiffResult = {
  result: TaskConfig;
  safeTxTypedData?: SafeTxTypedData;
};

let cachedBundledConfig: InternalResolvedContractsConfig | null = null;

function normalizeHex(hex: string): Hex {
  const h = (hex || '').toLowerCase();
  if (!h.startsWith('0x')) return ('0x' + h) as Hex;
  return ('0x' + h.slice(2)) as Hex;
}

function normalize32(h: string): Hex {
  const v = (h || '').toLowerCase();
  const body = v.startsWith('0x') ? v.slice(2) : v;
  return ('0x' + body.padStart(64, '0')) as Hex;
}

function equalHex(a: string, b: string): boolean {
  const na = normalize32(a);
  const nb = normalize32(b);
  return na === nb;
}

function bigintToHex(value: bigint): Hex {
  if (value < BigInt(0)) throw new Error('Negative bigint cannot be converted to hex');
  return ('0x' + value.toString(16)) as Hex;
}

export function resolveContractsConfig(rawConfig: unknown): ResolvedContractsConfig {
  const parsed = rawConfig as {
    contracts: Record<string, Record<string, RawContractCfg>>;
    storageLayouts: Record<string, Record<string, SlotCfg>>;
  };

  const out: { contracts: Record<string, Record<string, ContractCfg>> } = { contracts: {} };

  // Normalize storage layouts: ensure lowercase slot keys
  const normalizedLayouts: Record<string, Record<string, SlotCfg>> = {};
  for (const [layoutName, slots] of Object.entries(parsed.storageLayouts || {})) {
    const layoutSlots: Record<string, SlotCfg> = {};
    for (const [slotKey, slotVal] of Object.entries(slots || {})) {
      layoutSlots[slotKey.toLowerCase()] = slotVal;
    }
    normalizedLayouts[layoutName] = layoutSlots;
  }

  for (const [chainId, contracts] of Object.entries(parsed.contracts || {})) {
    const lowerChain = chainId.trim();
    out.contracts[lowerChain] = {};
    for (const [addr, def] of Object.entries(contracts || {})) {
      const lowerAddr = addr.toLowerCase();
      const rawSlots = def.slots;
      let slots: Record<string, SlotCfg> = {};

      if (typeof rawSlots === 'string') {
        // Expect pattern: "{{storageLayouts.NAME}}"
        const m = rawSlots.match(/^\{\{storageLayouts\.(.+)\}\}$/);
        if (!m) {
          throw new Error(`Invalid slots reference for ${addr} on chain ${chainId}: ${rawSlots}`);
        }
        const layout = normalizedLayouts[m[1]];
        if (!layout) {
          throw new Error(`Missing storageLayouts.${m[1]} for ${addr} on ${chainId}`);
        }
        slots = layout;
      } else if (rawSlots && typeof rawSlots === 'object') {
        // Inline slots, normalize keys and field names
        const inline: Record<string, SlotCfg> = {};
        for (const [k, v] of Object.entries(rawSlots as Record<string, SlotCfg>)) {
          inline[k.toLowerCase()] = v;
        }
        slots = inline;
      } else {
        slots = {};
      }

      const normalizedSlots: Record<string, SlotCfg> = {};
      for (const [k, v] of Object.entries(slots)) normalizedSlots[k.toLowerCase()] = v;
      out.contracts[lowerChain][lowerAddr] = { name: def.name, slots: normalizedSlots };
    }
  }

  return out as InternalResolvedContractsConfig;
}

function loadBundledContractsConfig(): InternalResolvedContractsConfig {
  if (!cachedBundledConfig) {
    cachedBundledConfig = resolveContractsConfig(contractsCfg) as InternalResolvedContractsConfig;
  }
  return cachedBundledConfig;
}

function getDomainAndMessageHashes(dataToSign: string): { domainHash: Hex; messageHash: Hex } {
  const v = dataToSign.trim();
  if (!v.startsWith('0x1901')) {
    throw new Error('dataToSign must start with EIP-712 prefix 0x1901');
  }
  const hex = v.slice(6);
  if (hex.length !== 128) {
    throw new Error(
      `expected 64 bytes (128 hex chars) for domain and message hashes after 0x1901, got ${hex.length} chars`
    );
  }
  if (!/^[0-9a-fA-F]{128}$/.test(hex)) {
    throw new Error('dataToSign contains non-hex characters after 0x1901');
  }
  const domainHash = ('0x' + hex.slice(0, 64)) as Hex;
  const messageHash = ('0x' + hex.slice(64, 128)) as Hex;
  return { domainHash, messageHash };
}

function decodeOverrides(encoded: string): PayloadDecoded {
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
    encoded as Hex
  );
  return tuple;
}

function decodeStateDiff(encoded: string): readonly VmSafeAccountAccess[] {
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
    encoded as Hex
  );

  return accesses;
}

function decodePreimages(encoded: string): readonly ParentPreimage[] {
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
    encoded as Hex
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
      const slot = normalizeHex(a.slot);
      let slotValues = observedSlotValues.get(addr);
      if (!slotValues) {
        slotValues = new Map();
        observedSlotValues.set(addr, slotValues);
      }
      slotValues.set(slot, normalizeHex(a.newValue));
      if (!a.isWrite) continue;

      let acct = diffs.get(addr);
      if (!acct) {
        acct = { address: addr, storageDiffs: new Map(), slotValues };
        diffs.set(addr, acct);
      }
      const existing = acct.storageDiffs.get(slot) || {
        key: slot,
        before: normalizeHex(a.previousValue),
        after: normalizeHex(a.previousValue),
      };
      existing.after = normalizeHex(a.newValue);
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
  cfg: InternalResolvedContractsConfig,
  chainId: string,
  overrides: readonly StateOverrideDecoded[],
  parentMap: Map<Hex, Hex>,
  mappingKeys: readonly Address[] = []
): StateOverride[] {
  const result: StateOverride[] = [];
  const chainContracts = cfg.contracts[chainId] || {};
  // Sort overrides by address
  const sortedOverrides = [...overrides].sort((a, b) =>
    a.contractAddress.toLowerCase().localeCompare(b.contractAddress.toLowerCase())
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
      const contract = chainContracts[addrLower];
      entry = { contract, name: contract?.name ?? '<<ContractName>>', storageMap: new Map() };
      aggregated.set(addrLower, entry);
    }
    for (const s of o.overrides) {
      entry.storageMap.set(normalizeHex(s.key), {
        key: normalizeHex(s.key),
        value: normalizeHex(s.value),
      });
    }
  }

  // Phase 2: emit result, sorted by address (order preserved from sorted input)
  for (const [addrLower, { contract, name, storageMap }] of aggregated) {
    const sortedStorage = Array.from(storageMap.values()).sort((a, b) =>
      a.key.localeCompare(b.key)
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
  cfg: InternalResolvedContractsConfig,
  chainId: string,
  diffs: AccountStorageDiff[],
  parentMap: Map<Hex, Hex>,
  mappingKeys: readonly Address[] = []
): StateChange[] {
  const result: StateChange[] = [];
  const chainContracts = cfg.contracts[chainId] || {};
  const sortedDiffs = [...diffs].sort((a, b) => a.address.localeCompare(b.address));
  for (const d of sortedDiffs) {
    const contract = chainContracts[d.address];
    const name = contract?.name ?? '<<ContractName>>';
    const storageArray = Array.from(d.storageDiffs.values());
    storageArray.sort((a, b) => a.key.localeCompare(b.key));
    const changes = storageArray.map(s => {
      const slotCfg = resolveSlot(contract, s.key, parentMap, {
        mappingKeys,
        slotValues: d.slotValues,
      });
      return {
        key: s.key,
        before: normalizeHex(s.before),
        after: normalizeHex(s.after),
        description: slotCfg.summary,
        allowDifference: slotCfg.allowDifference,
      };
    });
    if (changes.length > 0) result.push({ name, address: getAddress(d.address), changes });
  }
  return result;
}

function extractBalanceChanges(
  cfg: InternalResolvedContractsConfig,
  chainId: string,
  decoded: readonly Pick<
    VmSafeAccountAccess,
    'account' | 'kind' | 'oldBalance' | 'newBalance' | 'reverted'
  >[]
): BalanceChange[] {
  const chainContracts = cfg.contracts[chainId] || {};
  type BalanceAccumulator = {
    delta: bigint;
    lastNew: bigint;
  };

  const accMap = new Map<string, BalanceAccumulator>();

  for (const access of decoded) {
    if (access.reverted) continue;
    const delta = access.newBalance - access.oldBalance;
    if (delta === BigInt(0) || access.kind === 1) continue;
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
    const contract = chainContracts[addr];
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

  result.sort((a, b) => a.address.localeCompare(b.address));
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
  for (const base of Object.keys(contract.slots) as Hex[]) {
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

  for (const [base, cfg] of Object.entries(contract.slots) as Array<[Hex, SlotCfg]>) {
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
    const found = contract?.slots?.[current];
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

export function decodeStateDiffFile(
  raw: unknown,
  options: DecodeStateDiffOptions
): DecodedStateDiffResult {
  const parsed = raw as ParsedInput;
  const { domainHash, messageHash } = getDomainAndMessageHashes(parsed.dataToSign);
  const payload = decodeOverrides(parsed.overrides);
  const decodedDiff = decodeStateDiff(parsed.stateDiff);
  const parentMap = buildParentMap(decodePreimages(parsed.preimages));
  const config =
    (options.config as InternalResolvedContractsConfig | undefined) ?? loadBundledContractsConfig();
  const diffs = Array.from(buildDiffsMap(decodedDiff).values());
  const balanceChanges = extractBalanceChanges(config, options.chainId, decodedDiff);
  const mappingKeys = collectMappingKeys(payload, diffs);

  const result: TaskConfig = {
    cmd: options.cmd,
    ledgerId: options.ledgerId,
    rpcUrl: options.rpcUrl,
    expectedDomainAndMessageHashes: {
      address: getAddress(parsed.targetSafe),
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

  const safeTxTypedData = parsed.safeTx
    ? buildSafeTxTypedData({
        encodedSafeTx: parsed.safeTx,
        safe: parsed.targetSafe,
        chainId: options.chainId,
        domainHash,
        messageHash,
      })
    : undefined;

  return { result, safeTxTypedData };
}
