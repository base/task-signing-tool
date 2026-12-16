import path from 'path';
import { promises as fs } from 'fs';
import { TASK_ORIGIN_COMMON_NAMES, TASK_ORIGIN_SIGNATURE_FILE_NAMES } from './constants';
import { defaultTaskCatalog } from './task-catalog';
import type { SafeTxTypedData } from './safe-typed-data';
import { parseForgeCommand } from './forge-command';
import { StateDiffClient } from './state-diff';
import { createAbortError } from './abort';
import { CommandTimeoutError, runCommand, tailOutput } from './subprocess';
import { buildDeterministicTarballBuffer, verifyTarballSignature } from './task-origin-validate';
import {
  BalanceChange,
  ExpectedHashes,
  NetworkType,
  StateChange,
  StateOverride,
  TaskConfig,
  TaskOriginRole,
  TaskOriginValidationConfig,
  ValidationData,
  TaskOriginSignerResult,
  TaskOriginValidation,
} from './types/index';
import { TASK_ORIGIN_ROLE_LABELS } from './validation-results-utils';

const INSTALL_DEPS_TIMEOUT_MS = 20 * 60 * 1000;

const activeValidationsKey = Symbol.for('task-signing-tool.activeValidations');
const activeValidations: Set<string> = ((globalThis as Record<symbol, Set<string> | undefined>)[
  activeValidationsKey
] ??= new Set());

const validationInProgressSymbol = Symbol.for('task-signing-tool.ValidationInProgressError');

export class ValidationInProgressError extends Error {
  readonly [validationInProgressSymbol] = true;

  constructor() {
    super('A validation is already in progress for this repository');
    this.name = 'ValidationInProgressError';
  }

  static [Symbol.hasInstance](instance: unknown): boolean {
    return (
      typeof instance === 'object' && instance !== null && validationInProgressSymbol in instance
    );
  }
}

export type ValidationServiceOpts = {
  upgradeId: string;
  network: NetworkType;
  taskConfigFileName: string;
  signal?: AbortSignal;
};

function getExpectedData(parsedConfig: TaskConfig): {
  stateOverrides: StateOverride[];
  stateChanges: StateChange[];
  balanceChanges: BalanceChange[];
  domainAndMessageHashes: ExpectedHashes;
} {
  return {
    stateOverrides: parsedConfig.stateOverrides,
    stateChanges: parsedConfig.stateChanges,
    balanceChanges: parsedConfig.balanceChanges ?? [],
    domainAndMessageHashes: parsedConfig.expectedDomainAndMessageHashes,
  };
}

async function installDependencies(
  taskDir: string,
  network: NetworkType,
  signal?: AbortSignal
): Promise<void> {
  if (signal?.aborted) {
    throw createAbortError('ValidationService::installDependencies: validation was aborted.');
  }

  console.log(`Installing dependencies for ${network} (cwd: ${taskDir})`);

  let result;
  try {
    // A task that holds several network configurations resolves its per-network
    // .env, and any network-specific dependency steps, from TASK_NETWORK, and
    // refuses to run without it.
    result = await runCommand({
      command: 'make',
      args: [`TASK_NETWORK=${network}`, 'deps'],
      cwd: taskDir,
      timeoutMs: INSTALL_DEPS_TIMEOUT_MS,
      signal,
    });
  } catch (error) {
    if (error instanceof CommandTimeoutError) {
      throw new Error(
        'Dependency installation timed out (20 minutes). This upgrade may require manual setup.',
        { cause: error }
      );
    }
    if (
      error instanceof Error &&
      ((error.cause as NodeJS.ErrnoException | undefined)?.code === 'ENOENT' ||
        error.message.includes('ENOENT'))
    ) {
      throw new Error('make command not found. Please ensure make is installed on the system.', {
        cause: error,
      });
    }
    throw error;
  }

  if (result.code !== 0) {
    const reason = result.signal
      ? `terminated by signal ${result.signal}`
      : `failed with exit code ${result.code}`;
    const details = [
      result.stdout ? `\nStdout: ${tailOutput(result.stdout)}` : '',
      result.stderr ? `\nStderr: ${tailOutput(result.stderr)}` : '',
    ].join('');
    throw new Error(`make deps ${reason}.${details}`);
  }

  if (signal?.aborted) {
    throw createAbortError('ValidationService::installDependencies: validation was aborted.');
  }

  console.log(`Dependencies installed for ${network}`);
}

async function runStateDiffSimulation(
  scriptPath: string,
  cfg: TaskConfig,
  stateDiffClient: StateDiffClient,
  signal?: AbortSignal
): Promise<{
  stateOverrides: StateOverride[];
  stateChanges: StateChange[];
  balanceChanges: BalanceChange[];
  domainAndMessageHashes: ExpectedHashes;
  safeTxTypedData?: SafeTxTypedData;
}> {
  console.log('Running state-diff simulation...');
  const { parts: forgeCmd } = parseForgeCommand(cfg.cmd);
  const stateDiffResult = await stateDiffClient.simulate(
    cfg.rpcUrl,
    forgeCmd,
    scriptPath,
    signal ? { signal } : undefined
  );

  console.log(
    `✅ State-diff simulation completed: ${
      stateDiffResult.result.stateOverrides.length
    } state overrides, ${stateDiffResult.result.stateChanges.length} state changes, ${
      stateDiffResult.result.balanceChanges?.length ?? 0
    } balance changes found`
  );

  return {
    stateOverrides: stateDiffResult.result.stateOverrides,
    stateChanges: stateDiffResult.result.stateChanges,
    balanceChanges: stateDiffResult.result.balanceChanges ?? [],
    domainAndMessageHashes: stateDiffResult.result.expectedDomainAndMessageHashes,
    safeTxTypedData: stateDiffResult.safeTxTypedData,
  };
}

async function validateSigner(
  signatureDir: string,
  role: TaskOriginRole,
  allowedDir: string,
  tarball: Buffer,
  commonNameOverride?: string // Only used for taskCreator
): Promise<TaskOriginSignerResult> {
  // Get signatureFileName from constants (hardcoded for all roles)
  const signatureFileName = TASK_ORIGIN_SIGNATURE_FILE_NAMES[role];
  const signatureFile = path.join(signatureDir, signatureFileName);

  // Get commonName: from config for taskCreator, from constants for facilitators
  const commonName =
    commonNameOverride ?? TASK_ORIGIN_COMMON_NAMES[role as keyof typeof TASK_ORIGIN_COMMON_NAMES];

  await verifyTarballSignature({
    tarball,
    signatureFile,
    commonName,
    role,
    allowedDir,
  });

  return {
    role,
    success: true,
  };
}

/**
 * Validates task origin signatures. Aggregates all results and returns instead of throwing.
 */
async function runTaskOriginValidation(
  taskOriginDir: string,
  signatureDir: string,
  config: TaskOriginValidationConfig,
  allowedDir: string
): Promise<TaskOriginValidation> {
  const roles = [
    ['taskCreator', config.taskCreator.commonName],
    ['baseFacilitator'],
    ['securityCouncilFacilitator'],
  ] as const;

  let tarball: Buffer;
  try {
    tarball = await buildDeterministicTarballBuffer(taskOriginDir, allowedDir);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    console.log(`  ✗ Failed to build task tarball: ${message}`);
    const results: TaskOriginSignerResult[] = roles.map(([role]) => ({
      role,
      success: false,
      error: message,
    }));
    console.log(
      `⚠️ Task origin validation completed with failures: 0/${results.length} signatures verified`
    );
    return { enabled: true, results };
  }

  const results: TaskOriginSignerResult[] = [];

  for (const [role, commonName] of roles) {
    const label = TASK_ORIGIN_ROLE_LABELS[role];
    console.log(`🔐 Validating ${label} signature...`);
    try {
      results.push(await validateSigner(signatureDir, role, allowedDir, tarball, commonName));
      console.log(`  ✓ ${label} signature verified`);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      console.log(`  ✗ ${label} signature failed: ${message}`);
      results.push({
        role,
        success: false,
        error: message,
      });
    }
  }

  const passedCount = results.filter(r => r.success).length;
  const totalCount = results.length;

  if (passedCount === totalCount) {
    console.log(
      `✅ Task origin validation completed: ${passedCount}/${totalCount} signatures verified`
    );
  } else {
    console.log(
      `⚠️ Task origin validation completed with failures: ${passedCount}/${totalCount} signatures verified`
    );
  }

  return { enabled: true, results };
}

/**
 * Main validation flow that orchestrates script extraction, simulation, and config parsing.
 */
export async function validateUpgrade(opts: ValidationServiceOpts): Promise<ValidationData> {
  console.log(`🚀 Starting validation for ${opts.upgradeId} on ${opts.network}`);
  if (opts.signal?.aborted) {
    throw createAbortError('ValidationService::validateUpgrade: validation was aborted.');
  }

  const catalog = defaultTaskCatalog();
  const cfg = catalog.loadProfile(opts.upgradeId, opts.network, opts.taskConfigFileName);
  const { evmDir, taskDir, taskOriginDir, signaturesDir } = catalog.taskDirs(
    opts.upgradeId,
    opts.network
  );
  const stateDiffClient = new StateDiffClient(0, catalog.root);

  // Determine task origin validation state
  let taskOriginValidation: TaskOriginValidation;
  if (cfg.skipTaskOriginValidation === true) {
    if (opts.network === NetworkType.Mainnet) {
      throw new Error(
        'ValidationService::validateUpgrade: skipTaskOriginValidation is not allowed on mainnet. ' +
          'Task origin validation is required on mainnet.'
      );
    }
    console.log(
      '⚠️ Task origin validation is explicitly skipped in config (acceptable for testnet)'
    );
    taskOriginValidation = {
      enabled: false,
      results: [],
    };
  } else if (!cfg.taskOriginConfig) {
    throw new Error(
      'ValidationService::validateUpgrade: taskOriginConfig is required when task origin validation is enabled.' +
        (opts.network === NetworkType.Mainnet
          ? ''
          : ' Set skipTaskOriginValidation: true to disable validation (acceptable for testnet environments).')
    );
  } else {
    console.log('🔐 Running task origin validation (must pass before simulation)...');
    taskOriginValidation = await runTaskOriginValidation(
      taskOriginDir,
      signaturesDir,
      cfg.taskOriginConfig,
      catalog.root
    );
  }

  // Check if task origin validation failed - if so, skip simulation
  const hasTaskOriginFailure =
    taskOriginValidation.enabled && taskOriginValidation.results.some(r => !r.success);

  if (hasTaskOriginFailure) {
    console.log('❌ Task origin validation failed - skipping simulation');
    const expected = getExpectedData(cfg);
    return {
      ledgerId: cfg.ledgerId,
      expected,
      actual: {
        stateOverrides: [],
        stateChanges: [],
        balanceChanges: [],
      },
      taskOriginValidation,
    };
  }

  if (opts.signal?.aborted) {
    throw createAbortError('ValidationService::validateUpgrade: validation was aborted.');
  }

  const lockKey = await fs.realpath(catalog.root);
  if (opts.signal?.aborted) {
    throw createAbortError('ValidationService::validateUpgrade: validation was aborted.');
  }
  if (activeValidations.has(lockKey)) {
    throw new ValidationInProgressError();
  }
  activeValidations.add(lockKey);
  try {
    await installDependencies(taskDir, opts.network, opts.signal);

    // Run the task simulation
    const expected = getExpectedData(cfg);
    const actual = await runStateDiffSimulation(evmDir, cfg, stateDiffClient, opts.signal);

    return {
      ledgerId: cfg.ledgerId,
      expected,
      actual,
      taskOriginValidation,
    };
  } finally {
    activeValidations.delete(lockKey);
  }
}
