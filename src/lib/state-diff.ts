import { promises as fs } from 'fs';
import path from 'path';
import { createPublicClient, http, isAddress } from 'viem';
import { z } from 'zod';
import { createAbortError } from './abort';
import {
  extractScriptFilePath,
  formatForgeCommand,
  validateForgeCommandParts,
} from './forge-command';
import { assertRealPathWithinDir, assertWithinDir } from './path-validation';
import { buildSafeTxTypedData, type SafeTxTypedData } from './safe-typed-data';
import {
  buildDiffsMap,
  buildParentMap,
  buildTaskConfig,
  decodeOverrides,
  decodePreimages,
  decodeStateDiff,
  extractBalanceChanges,
  getDomainAndMessageHashes,
  loadAndResolveConfig,
} from './state-diff-decoder';
import {
  buildSubprocessEnv,
  runCommand as runSubprocess,
  tailOutput,
  type RunCommandResult,
  type SubprocessEnv,
} from './subprocess';
import type { TaskConfig } from './types/index';

export {
  AccountAccessKind,
  addressMappingSlot,
  arrayDataSlot,
  collectMappingKeys,
  resolveSlot,
  type AccountAccessKindValue,
  type ContractCfg,
  type SlotCfg,
  type SlotElementsCfg,
  type SlotResolutionCtx,
} from './state-diff-decoder';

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

const HEX_STRING_REGEX = /^0x(?:[0-9a-fA-F]{2})*$/;

export const StateDiffFileSchema = z.object({
  targetSafe: z.string().refine(val => isAddress(val), {
    message: 'targetSafe must be a valid Ethereum address',
  }),
  dataToSign: z.string().min(1),
  stateDiff: z.string().regex(HEX_STRING_REGEX, 'stateDiff must be a valid 0x-prefixed hex string'),
  preimages: z.string().regex(HEX_STRING_REGEX, 'preimages must be a valid 0x-prefixed hex string'),
  overrides: z.string().regex(HEX_STRING_REGEX, 'overrides must be a valid 0x-prefixed hex string'),
  // Optional hex-encoded ABI SafeTx struct for targetSafe; needed for Trezor (full EIP-712) signing.
  safeTx: z
    .string()
    .regex(HEX_STRING_REGEX, 'safeTx must be a valid 0x-prefixed hex string')
    .optional(),
});

export type EncodedStateDiff = z.infer<typeof StateDiffFileSchema>;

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
    const realAllowedDir = await fs.realpath(this.allowedDir);
    // Validate workdir (including resolved symlinks) to prevent path traversal attacks
    const realWorkdir = await assertRealPathWithinDir(workdir, realAllowedDir);
    const parsedCmd = validateForgeCommandParts(forgeCmdParts);
    await this.assertScriptTargetWithinAllowedDir(
      parsedCmd.scriptTarget,
      realWorkdir,
      realAllowedDir
    );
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

      const cmd = formatForgeCommand(parsedCmd);
      console.log(`🔧 Running forge in ${realWorkdir}: ${cmd}`);

      const spawnEnv = buildSubprocessEnv({ ...parsedCmd.env, RECORD_STATE_DIFF: 'true' });

      const { stdout, stderr, stdoutTruncated, code, signal } = await this.runCommand(
        parsedCmd.command,
        parsedCmd.args,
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
      const { domainHash, messageHash } = getDomainAndMessageHashes(parsed.dataToSign);
      const payload = decodeOverrides(parsed.overrides);
      const decodedDiff = decodeStateDiff(parsed.stateDiff);
      const decodedPreimages = decodePreimages(parsed.preimages);
      const parentMap = buildParentMap(decodedPreimages);
      const config = loadAndResolveConfig();
      const diffsMap = buildDiffsMap(decodedDiff);
      const balanceChanges = extractBalanceChanges(config, chainIdStr, decodedDiff);

      const result = buildTaskConfig({
        cmd,
        ledgerId: this.ledgerId,
        rpcUrl,
        targetSafe: parsed.targetSafe,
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
    env: SubprocessEnv,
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
    realWorkdir: string,
    realAllowedDir: string
  ): Promise<void> {
    const scriptFile = extractScriptFilePath(scriptTarget);
    assertWithinDir(path.resolve(realWorkdir, scriptFile), realAllowedDir);
    // Resolve the unnormalized relative path so symlink + `..` segments (e.g. `link/../Evil.s.sol`)
    // follow symlinks the way the OS kernel does rather than collapsing lexically before realpath.
    const rawScriptPath = realWorkdir.endsWith(path.sep)
      ? `${realWorkdir}${scriptFile}`
      : `${realWorkdir}${path.sep}${scriptFile}`;
    try {
      await assertRealPathWithinDir(rawScriptPath, realAllowedDir);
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

  private async readEncodedStateDiff(filePath: string): Promise<EncodedStateDiff> {
    let raw: string;
    try {
      raw = await fs.readFile(filePath, 'utf-8');
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        throw new Error(`stateDiff.json not found at ${filePath}`);
      }
      throw err;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch (err: unknown) {
      throw new Error(
        `Invalid JSON in stateDiff.json at ${filePath}: ${err instanceof Error ? err.message : String(err)}`
      );
    }

    const validated = StateDiffFileSchema.safeParse(parsedJson);
    if (!validated.success) {
      const details = validated.error.issues
        .map(issue => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
        .join('; ');
      throw new Error(`Invalid stateDiff.json at ${filePath}: ${details}`);
    }

    return validated.data;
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
}
