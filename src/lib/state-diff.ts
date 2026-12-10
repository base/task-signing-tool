import { promises as fs } from 'fs';
import path from 'path';
import {
  createPublicClient,
  http,
  decodeAbiParameters,
  encodeAbiParameters,
  keccak256,
  Hex,
  Address,
  getAddress,
} from 'viem';
import { BalanceChange, StateChange, StateOverride, TaskConfig } from './types/index';
import contractsCfg from './config/contracts.json';
import { createAbortError } from './abort';
import { assertRealPathWithinDir, assertWithinDir } from './path-validation';
import {
  extractScriptFilePath,
  formatForgeCommand,
  validateForgeCommandParts,
} from './forge-command';
import { buildSafeTxTypedData, type SafeTxTypedData } from './safe-typed-data';
import { runCommand as runSubprocess, tailOutput, type RunCommandResult } from './subprocess';

const activeSimulationsKey = Symbol.for('task-signing-tool.activeSimulations');
const activeSimulations: Set<string> = ((globalThis as Record<symbol, Set<string> | undefined>)[
  activeSimulationsKey
] ??= new Set());

const simulationInProgressSymbol = Symbol.for('task-signing-tool.SimulationInProgressError');

export class SimulationInProgressError extends Error {
  readonly [simulationInProgressSymbol] = true;

  constructor() {
    super('A state-diff simulation is already in progress for this workspace');
    this.name = 'SimulationInProgressError';
  }

  static [Symbol.hasInstance](instance: unknown): boolean {
    return (
      typeof instance === 'object' && instance !== null && simulationInProgressSymbol in instance
    );
  }
}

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
export type SlotElementsCfg = {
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
export type SlotCfg = {
  summary: string;
  overrideMeaning: string;
  allowDifference: boolean;
  allowOverrideDifference: boolean;
  elements?: SlotElementsCfg;
};
export type ContractCfg = { name: string; slots: Record<string, SlotCfg> };
type RawContractCfg = { name: string; slots?: string | Record<string, SlotCfg> };

// Extra context used to resolve slots that are derived rather than declared.
export type SlotResolutionCtx = {
  // Candidate keys for an address-keyed mapping whose preimage Foundry did not record.
  mappingKeys?: readonly Address[];
  // Post-state value of each changed slot on the same contract, used to bound array indices.
  slotValues?: Map<Hex, Hex>;
};

const FORGE_TIMEOUT_MS = 120_000;
const RPC_TIMEOUT_MS = 10_000;

export class StateDiffClient {
  private readonly ledgerId: number;
  private readonly allowedDir: string;

  constructor(ledgerId: number = 0, allowedDir?: string) {
    this.ledgerId = ledgerId;
    // Default to current working directory if no root is specified
    this.allowedDir = allowedDir ? path.resolve(allowedDir) : process.cwd();
  }

  async simulate(
    rpcUrl: string,
    forgeCmdParts: readonly string[],
    workdir: string,
    options?: { signal?: AbortSignal }
  ): Promise<{
    result: TaskConfig;
    forgeOutput: string;
    safeTxTypedData?: SafeTxTypedData;
  }> {
    // Validate workdir (including resolved symlinks) to prevent path traversal attacks
    const realWorkdir = await assertRealPathWithinDir(workdir, this.allowedDir);
    const {
      command,
      args,
      env: envAssignments,
      scriptTarget,
    } = validateForgeCommandParts(forgeCmdParts);
    await this.assertScriptTargetWithinAllowedDir(scriptTarget, realWorkdir);
    const stateDiffPath = this.stateDiffFilePath(realWorkdir);

    if (options?.signal?.aborted) {
      throw createAbortError('StateDiffClient::simulate: simulation was aborted.');
    }

    if (activeSimulations.has(realWorkdir)) {
      throw new SimulationInProgressError();
    }
    activeSimulations.add(realWorkdir);
    let shouldCleanup = false;
    try {
      await this.deleteFile(stateDiffPath);
      shouldCleanup = true;

      const cmd = formatForgeCommand(forgeCmdParts);
      console.log(`🔧 Running forge in ${realWorkdir}: ${cmd}`);

      const spawnEnv = { ...process.env, ...envAssignments, RECORD_STATE_DIFF: 'true' };

      const { stdout, stderr, stdoutTruncated, code, signal } = await this.runCommand(
        command,
        args,
        realWorkdir,
        FORGE_TIMEOUT_MS,
        spawnEnv,
        options?.signal
      );
      if (code !== 0) {
        const reason = signal ? `terminated by signal ${signal}` : `failed with exit code ${code}`;
        throw new Error(
          `StateDiffClient::simulate: forge command ${reason}.\nStdout: ${tailOutput(stdout)}\nStderr: ${tailOutput(stderr)}`
        );
      }

      if (stdoutTruncated) {
        console.warn(
          '⚠️ forge stdout exceeded buffer limit and was truncated; early output was dropped.'
        );
      }

      if (stderr) {
        console.warn('⚠️ forge stderr:', tailOutput(stderr));
      }

      if (options?.signal?.aborted) {
        throw createAbortError('StateDiffClient::simulate: simulation was aborted.');
      }

      const chainIdStr = await this.fetchChainId(rpcUrl, options?.signal);

      const parsed = await this.readEncodedStateDiff(stateDiffPath);
      const { domainHash, messageHash } = this.getDomainAndMessageHashes(parsed.dataToSign);
      const payload = this.decodeOverrides(parsed.overrides);
      const decodedDiff = this.decodeStateDiff(parsed.stateDiff);
      const decodedPreimages = this.decodePreimages(parsed.preimages);
      const parentMap = this.buildParentMap(decodedPreimages);
      const config = this.loadAndResolveConfig();
      const diffsMap = this.buildDiffsMap(decodedDiff);
      const balanceChanges = this.extractBalanceChanges(config, chainIdStr, decodedDiff);

      const result = this.buildTaskConfig({
        cmd,
        rpcUrl,
        parsed,
        domainHash,
        messageHash,
        config,
        chainIdStr,
        payload,
        diffs: Array.from(diffsMap.values()),
        balanceChanges,
        parentMap,
      });

      console.log('✅ State-diff transformation completed');
      const simResult = {
        result,
        forgeOutput: stdout,
        safeTxTypedData: parsed.safeTx
          ? buildSafeTxTypedData({
              encodedSafeTx: parsed.safeTx,
              safe: parsed.targetSafe,
              chainId: chainIdStr,
              domainHash,
              messageHash,
            })
          : undefined,
      };
      shouldCleanup = false;
      await this.deleteFile(stateDiffPath);
      return simResult;
    } catch (err) {
      if (shouldCleanup) {
        try {
          await this.deleteFile(stateDiffPath);
        } catch (cleanupErr) {
          console.warn('⚠️ Cleanup failed after simulation error:', cleanupErr);
        }
      }
      throw err;
    } finally {
      activeSimulations.delete(realWorkdir);
    }
  }

  private runCommand(
    command: string,
    args: string[],
    cwd: string,
    timeoutMs: number,
    env: NodeJS.ProcessEnv,
    signal?: AbortSignal
  ): Promise<RunCommandResult> {
    return runSubprocess({ command, args, cwd, timeoutMs, env, signal });
  }

  private async fetchChainId(rpcUrl: string, signal?: AbortSignal): Promise<string> {
    // Disable viem's internal timer and drive timeout + caller cancellation through one signal
    // because viem's HTTP transport replaces its internal timeout signal when a caller signal is
    // provided.
    const rpcTimeoutSignal = AbortSignal.timeout(RPC_TIMEOUT_MS);
    const rpcSignal = signal ? AbortSignal.any([signal, rpcTimeoutSignal]) : rpcTimeoutSignal;
    const client = createPublicClient({ transport: http(rpcUrl, { timeout: 0 }) });
    try {
      const chainIdHex = (await client.request(
        { method: 'eth_chainId' },
        { signal: rpcSignal }
      )) as string;
      return BigInt(chainIdHex).toString();
    } catch (err) {
      if (signal?.aborted) {
        throw createAbortError('StateDiffClient::simulate: simulation was aborted.');
      }
      if (rpcTimeoutSignal.aborted) {
        throw new Error(
          `StateDiffClient::simulate: eth_chainId RPC timed out after ${RPC_TIMEOUT_MS}ms.`
        );
      }
      throw err;
    }
  }

  private async assertScriptTargetWithinAllowedDir(
    scriptTarget: string,
    realWorkdir: string
  ): Promise<void> {
    const scriptFile = extractScriptFilePath(scriptTarget);
    const realAllowedDir = await fs.realpath(this.allowedDir);
    assertWithinDir(path.resolve(realWorkdir, scriptFile), realAllowedDir);
    // Resolve the unnormalized relative path so symlink + `..` segments (e.g. `link/../Evil.s.sol`)
    // follow symlinks the way the OS kernel does rather than collapsing lexically before realpath.
    const rawScriptPath = realWorkdir.endsWith(path.sep)
      ? `${realWorkdir}${scriptFile}`
      : `${realWorkdir}${path.sep}${scriptFile}`;
    try {
      const realScript = await fs.realpath(rawScriptPath);
      assertWithinDir(realScript, realAllowedDir);
    } catch (err: unknown) {
      // Bare contract names (e.g. `forge script Upgrade`) are resolved by Foundry inside `script/`/`src/`
      // rather than as a direct path under `realWorkdir`, so ENOENT is allowed here.
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err;
      }
    }
  }

  private stateDiffFilePath(workdir: string): string {
    return path.join(path.resolve(workdir), 'stateDiff.json');
  }

  private async readEncodedStateDiff(filePath: string): Promise<ParsedInput> {
    try {
      const raw = await fs.readFile(filePath, 'utf-8');
      return JSON.parse(raw) as ParsedInput;
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        throw new Error(`stateDiff.json not found at ${filePath}`);
      }
      throw err;
    }
  }

  private async deleteFile(filePath: string): Promise<void> {
    try {
      await fs.unlink(filePath);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return;
      }
      throw new Error(`Failed to delete stateDiff.json at ${filePath}: ${String(err)}`);
    }
  }

  private getDomainAndMessageHashes(dataToSign: string): { domainHash: Hex; messageHash: Hex } {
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

  private decodeOverrides(encoded: string): PayloadDecoded {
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

  private decodeStateDiff(encoded: string): readonly VmSafeAccountAccess[] {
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

  private decodePreimages(encoded: string): readonly ParentPreimage[] {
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

  private static configCache: { contracts: Record<string, Record<string, ContractCfg>> } | null =
    null;

  private loadAndResolveConfig(): { contracts: Record<string, Record<string, ContractCfg>> } {
    if (StateDiffClient.configCache) return StateDiffClient.configCache;

    const parsed = contractsCfg as unknown as {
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

    StateDiffClient.configCache = out;
    return out;
  }

  private buildDiffsMap(
    decoded: readonly Pick<VmSafeAccountAccess, 'storageAccesses' | 'reverted'>[]
  ): Map<string, AccountStorageDiff> {
    const diffs = new Map<string, AccountStorageDiff>();
    const observedSlotValues = new Map<string, Map<Hex, Hex>>();
    for (const d of decoded) {
      if (d.reverted) continue;
      for (const a of d.storageAccesses) {
        if (a.reverted) continue;
        const addr = a.account.toLowerCase();
        const slot = this.n(a.slot);
        let slotValues = observedSlotValues.get(addr);
        if (!slotValues) {
          slotValues = new Map();
          observedSlotValues.set(addr, slotValues);
        }
        slotValues.set(slot, this.n(a.newValue));
        if (!a.isWrite) continue;

        let acct = diffs.get(addr);
        if (!acct) {
          acct = { address: addr, storageDiffs: new Map(), slotValues };
          diffs.set(addr, acct);
        }
        const existing = acct.storageDiffs.get(slot) || {
          key: slot,
          before: this.n(a.previousValue),
          after: this.n(a.previousValue),
        };
        existing.after = this.n(a.newValue);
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

  private convertOverridesToJSON(
    cfg: { contracts: Record<string, Record<string, ContractCfg>> },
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
        entry.storageMap.set(this.n(s.key), { key: this.n(s.key), value: this.n(s.value) });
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

  private convertDiffsToJSON(
    cfg: { contracts: Record<string, Record<string, ContractCfg>> },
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
          before: this.n(s.before),
          after: this.n(s.after),
          description: slotCfg.summary,
          allowDifference: slotCfg.allowDifference,
        };
      });
      if (changes.length > 0) result.push({ name, address: getAddress(d.address), changes });
    }
    return result;
  }

  private extractBalanceChanges(
    cfg: { contracts: Record<string, Record<string, ContractCfg>> },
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

  private n(hex: string): Hex {
    const h = (hex || '').toLowerCase();
    if (!h.startsWith('0x')) return ('0x' + h) as Hex;
    return ('0x' + h.slice(2)) as Hex;
  }

  private buildParentMap(decodedPreimages: readonly ParentPreimage[]): Map<Hex, Hex> {
    const parentMap = new Map<Hex, Hex>();
    for (const p of decodedPreimages) {
      parentMap.set(normalize32(p.slot), normalize32(p.parent));
    }
    return parentMap;
  }

  private buildTaskConfig(params: {
    cmd: string;
    rpcUrl: string;
    parsed: ParsedInput;
    domainHash: Hex;
    messageHash: Hex;
    config: { contracts: Record<string, Record<string, ContractCfg>> };
    chainIdStr: string;
    payload: PayloadDecoded;
    diffs: AccountStorageDiff[];
    balanceChanges: BalanceChange[];
    parentMap: Map<Hex, Hex>;
  }): TaskConfig {
    const {
      cmd,
      rpcUrl,
      parsed,
      domainHash,
      messageHash,
      config,
      chainIdStr,
      payload,
      diffs,
      balanceChanges,
      parentMap,
    } = params;

    const mappingKeys = collectMappingKeys(payload, diffs);

    return {
      cmd,
      ledgerId: this.ledgerId,
      rpcUrl,
      expectedDomainAndMessageHashes: {
        address: getAddress(parsed.targetSafe),
        domainHash,
        messageHash,
      },
      stateOverrides: this.convertOverridesToJSON(
        config,
        chainIdStr,
        payload.stateOverrides,
        parentMap,
        mappingKeys
      ),
      stateChanges: this.convertDiffsToJSON(config, chainIdStr, diffs, parentMap, mappingKeys),
      balanceChanges,
    };
  }
}

function equalHex(a: string, b: string): boolean {
  const na = normalize32(a);
  const nb = normalize32(b);
  return na === nb;
}

function normalize32(h: string): Hex {
  const v = (h || '').toLowerCase();
  const body = v.startsWith('0x') ? v.slice(2) : v;
  return ('0x' + body.padStart(64, '0')) as Hex;
}

// Slot holding element 0 of the dynamic array whose length lives at `baseSlot`. Solidity
// stores element `i` at this value plus `i`.
export function arrayDataSlot(baseSlot: Hex): Hex {
  return keccak256(normalize32(baseSlot));
}

// Slot holding `mapping[key]` for a mapping declared at `baseSlot`, matching Solidity's
// `keccak256(abi.encode(key, baseSlot))`.
export function addressMappingSlot(key: Address, baseSlot: Hex): Hex {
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
export function resolveSlot(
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
export function collectMappingKeys(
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

function bigintToHex(value: bigint): Hex {
  if (value < BigInt(0)) throw new Error('Negative bigint cannot be converted to hex');
  return ('0x' + value.toString(16)) as Hex;
}
