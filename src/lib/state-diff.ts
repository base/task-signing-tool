import { promises as fs } from 'fs';
import path from 'path';
import { createAbortError } from './abort';
import {
  extractScriptFilePath,
  formatForgeCommand,
  validateForgeCommandParts,
} from './forge-command';
import { assertRealPathWithinDir, assertWithinDir } from './path-validation';
import { parsePositiveHexQuantity, rpcRequest, validateHttpRpcUrl } from './rpc';
import type { SafeTxTypedData } from './safe-typed-data';
import { decodeStateDiffFile } from './state-diff-decoder';
import {
  runCommand as runSubprocess,
  tailOutput,
  type RunCommandResult,
  type SubprocessEnv,
} from './subprocess';
import type { TaskConfig } from './types/index';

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

const FORGE_TIMEOUT_MS = 120_000;
const RPC_TIMEOUT_MS = 10_000;

const FORGE_SUBPROCESS_ALLOW_ENV_KEYS = [
  // Non-secret mise toolchain paths/trust/offline options (excludes MISE_GITHUB_TOKEN, MISE_HTTP_AUTH, MISE_ENV)
  'MISE_DATA_DIR',
  'MISE_CONFIG_DIR',
  'MISE_CACHE_DIR',
  'MISE_STATE_DIR',
  'MISE_GLOBAL_CONFIG_FILE',
  'MISE_GLOBAL_CONFIG_ROOT',
  'MISE_TRUSTED_CONFIG_PATHS',
  'MISE_SHIMS_DIR',
  'MISE_OFFLINE',
] as const;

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
    forgeOutputTruncated: boolean;
    safeTxTypedData?: SafeTxTypedData;
  }> {
    validateHttpRpcUrl(rpcUrl, 'RPC URL');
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

      const envOverrides = { ...parsedCmd.env, RECORD_STATE_DIFF: 'true' };

      const { stdout, stderr, stdoutTruncated, code, signal } = await this.runCommand(
        parsedCmd.command,
        parsedCmd.args,
        realWorkdir,
        FORGE_TIMEOUT_MS,
        envOverrides,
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

      const rawStateDiff = await this.readRawStateDiff(stateDiffPath);
      const { result, safeTxTypedData } = decodeStateDiffFile(rawStateDiff, {
        cmd,
        ledgerId: this.ledgerId,
        rpcUrl,
        chainId: chainIdStr,
        sourcePath: stateDiffPath,
      });

      console.log('✅ State-diff transformation completed');
      const simResult = {
        result,
        forgeOutput: stdout,
        forgeOutputTruncated: stdoutTruncated,
        safeTxTypedData,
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
    envOverrides: SubprocessEnv,
    signal?: AbortSignal
  ): Promise<RunCommandResult> {
    return runSubprocess({
      command,
      args,
      cwd,
      timeoutMs,
      allowEnvKeys: FORGE_SUBPROCESS_ALLOW_ENV_KEYS,
      envOverrides,
      signal,
    });
  }

  private async fetchChainId(rpcUrl: string, signal?: AbortSignal): Promise<string> {
    const chainIdHex = await rpcRequest({
      rpcUrl,
      method: 'eth_chainId',
      timeoutMs: RPC_TIMEOUT_MS,
      signal,
      abortMessage: 'StateDiffClient::simulate: simulation was aborted.',
      timeoutMessage: `StateDiffClient::simulate: eth_chainId RPC timed out after ${RPC_TIMEOUT_MS}ms.`,
      errorPrefix: 'StateDiffClient::simulate: eth_chainId RPC failed',
    });
    return parsePositiveHexQuantity(chainIdHex, 'eth_chainId').toString();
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

  private async readRawStateDiff(filePath: string): Promise<unknown> {
    let raw: string;
    try {
      raw = await fs.readFile(filePath, 'utf-8');
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        throw new Error(`stateDiff.json not found at ${filePath}`);
      }
      throw err;
    }

    try {
      return JSON.parse(raw);
    } catch (err: unknown) {
      throw new Error(
        `Invalid JSON in stateDiff.json at ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err }
      );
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
}
