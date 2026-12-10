/**
 * Parser, validator, and formatter for `forge script` commands stored in
 * Validation profiles or passed via `--forge-cmd`.
 *
 * Threat model: `StateDiffClient` spawns processes without a shell (`shell: false`),
 * and Task Origin signatures remain the primary integrity boundary (note `make deps`
 * also runs in the task directory). This module provides fail-closed defense-in-depth
 * so `cmd` can only invoke `forge script` (directly or via `mise exec -- forge script`)
 * with simulation-safe flags and environment variables.
 */

export class InvalidForgeCommandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidForgeCommandError';
  }
}

export type ParsedForgeCommand = {
  command: 'forge' | 'mise';
  args: string[];
  env: Record<string, string>;
  parts: string[];
};

const ENV_VAR_NAME_REGEX = /^[A-Z][A-Z0-9_]*$/;
const VERBOSITY_FLAG_REGEX = /^-v{1,5}$/;
const UNQUOTED_SHELL_META_REGEX = /[;|&><`]|\$\(/;

/**
 * Only explicitly safe `FOUNDRY_*` compiler/profile variables are allowed, and
 * their values are constrained (for example `FOUNDRY_SOLC_VERSION` must be a
 * bare semver string, never an executable path).
 */
const ALLOWED_FOUNDRY_ENV_VARS = new Map<string, RegExp>([
  ['FOUNDRY_PROFILE', /^[A-Za-z0-9._-]+$/],
  ['FOUNDRY_SOLC_VERSION', /^\d+\.\d+\.\d+$/],
  ['FOUNDRY_OPTIMIZER', /^(?:true|false)$/],
  ['FOUNDRY_OPTIMIZER_RUNS', /^\d+$/],
  ['FOUNDRY_BYTECODE_HASH', /^(?:none|ipfs|bzzr1)$/],
  ['FOUNDRY_EVM_VERSION', /^[a-z0-9_]+$/],
  ['FOUNDRY_VIA_IR', /^(?:true|false)$/],
]);

const DENIED_ENV_VARS = new Set([
  'PATH',
  'HOME',
  'SHELL',
  'ENV',
  'BASH_ENV',
  'ZDOTDIR',
  'IFS',
  'TMPDIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'SSLKEYLOGFILE',
  'CURL_CA_BUNDLE',
  'OPENSSL_CONF',
  'GOPATH',
  'GOBIN',
  'ETHERSCAN_API_KEY',
]);

const DENIED_ENV_VAR_PREFIXES = [
  'LD_',
  'DYLD_',
  'MISE_',
  'RTX_',
  'ASDF_',
  'XDG_',
  'NODE_',
  'GIT_',
  'CARGO_',
  'RUST',
  'DAPP_',
  'FOUNDRY_',
  'ETH_',
  'SOLC_',
  'SVM_',
  'AWS_',
  'GCP_',
  'TURNKEY_',
  'VERIFIER_',
  'PYTHON',
  'PERL',
  'RUBY',
] as const;

/**
 * Fail-closed allowlist of simulation-safe `forge script` boolean flags.
 * Excludes execution/signing/broadcast/FFI/project-escape/interactive flags
 * (`--ffi`, `--broadcast`, `--resume`, `--unlocked`, `--ledger`, `--trezor`,
 * `--aws`, `--gcp`, `--turnkey`, `--debug`, `--verify`, `--hardhat`, etc.).
 */
const ALLOWED_BOOLEAN_FLAGS = new Set([
  '--json',
  '--legacy',
  '--slow',
  '--non-interactive',
  '--no-storage-caching',
  '--no-rpc-rate-limit',
  '--no-rate-limit',
  '--no-auto-detect',
  '--no-cache',
  '--offline',
  '--via-ir',
  '--force',
  '--quiet',
  '-q',
  '--disable-code-size-limit',
  '--disable-block-gas-limit',
  '--no-block-gas-limit',
  '--no-gas-limit',
  '--enable-tx-gas-limit',
  '--tx-gas-limit',
  '--disable-labels',
  '--isolate',
]);

/**
 * Fail-closed allowlist of simulation-safe `forge script` value-taking flags.
 * Excludes compiler substitution (`--use`), path/config escape (`--root`,
 * `--config-path`, `-o`/`--out`, `-C`/`--contracts`, `-R`/`--remappings`,
 * `--lib-paths`, `--cache-path`, `--build-info-path`, `--allow-paths`, `--dump`),
 * wallet/key flags (`--private-key`, `--private-keys`, `--mnemonics`,
 * `--keystore`/`--keystores`, `--account`/`--accounts`, `--password*`, `-i`),
 * and verification flags (`--verifier*`, `--etherscan-api-key`).
 */
const ALLOWED_VALUE_FLAGS = new Set([
  '--rpc-url',
  '--fork-url',
  '-f',
  '--sig',
  '-s',
  '--sender',
  '--target-contract',
  '--tc',
  '--fork-block-number',
  '--fork-retries',
  '--fork-retry-backoff',
  '--chain',
  '--chain-id',
  '--evm-version',
  '--optimizer-runs',
  '--gas-estimate-multiplier',
  '-g',
  '--gas-price',
  '--with-gas-price',
  '--priority-gas-price',
  '--block-base-fee-per-gas',
  '--base-fee',
  '--block-timestamp',
  '--block-number',
  '--block-gas-limit',
  '--gas-limit',
  '--block-coinbase',
  '--block-difficulty',
  '--block-prevrandao',
  '--tx-origin',
  '--initial-balance',
  '--code-size-limit',
  '--memory-limit',
  '--compute-units-per-second',
  '--threads',
  '--jobs',
  '-j',
  '--batch-size',
  '--color',
  '--ignored-error-codes',
  '--skip',
]);

function hasDisallowedControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    // Allow tab (0x09); reject all other C0 control characters and DEL (0x7f).
    if ((code < 0x20 && code !== 0x09) || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function validateEnvAssignment(key: string, value: string): void {
  if (!ENV_VAR_NAME_REGEX.test(key)) {
    throw new InvalidForgeCommandError(
      `Invalid environment variable name "${key}": must match ^[A-Z][A-Z0-9_]*$.`
    );
  }

  const allowedFoundryPattern = ALLOWED_FOUNDRY_ENV_VARS.get(key);
  if (allowedFoundryPattern) {
    if (!allowedFoundryPattern.test(value)) {
      throw new InvalidForgeCommandError(
        `Invalid value "${value}" for environment variable "${key}".`
      );
    }
    return;
  }

  if (DENIED_ENV_VARS.has(key) || DENIED_ENV_VAR_PREFIXES.some(prefix => key.startsWith(prefix))) {
    throw new InvalidForgeCommandError(
      `Environment variable "${key}" is not allowed in forge commands.`
    );
  }
}

/**
 * Splits a command string into argv tokens supporting single quotes, double quotes,
 * and backslash escapes, without POSIX operator/glob splitting so unquoted Solidity
 * signatures like `--sig sign(address[]) [0x...]` remain intact.
 */
function tokenizeForgeCommand(cmd: string): string[] {
  if (hasDisallowedControlChar(cmd)) {
    throw new InvalidForgeCommandError(
      'Invalid forge command: control characters and newlines are not allowed.'
    );
  }

  const tokens: string[] = [];
  let current = '';
  let inToken = false;
  let quote: "'" | '"' | null = null;
  let unquotedChunk = '';

  const flushUnquoted = () => {
    if (unquotedChunk && UNQUOTED_SHELL_META_REGEX.test(unquotedChunk)) {
      throw new InvalidForgeCommandError(
        `Invalid forge command: shell operators are not allowed (found "${unquotedChunk}").`
      );
    }
    unquotedChunk = '';
  };

  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === '\\' && i + 1 < cmd.length) {
        const next = cmd[i + 1];
        if (next === '"' || next === '\\') {
          current += next;
          i += 1;
        } else {
          current += ch;
        }
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === ' ' || ch === '\t') {
      flushUnquoted();
      if (inToken) {
        tokens.push(current);
        current = '';
        inToken = false;
      }
      continue;
    }

    if (ch === '#' && !inToken) {
      throw new InvalidForgeCommandError('Invalid forge command: shell comments are not allowed.');
    }

    if (ch === "'" || ch === '"') {
      flushUnquoted();
      quote = ch;
      inToken = true;
      continue;
    }

    if (ch === '\\') {
      if (i + 1 >= cmd.length) {
        throw new InvalidForgeCommandError('Invalid forge command: trailing backslash escape.');
      }
      flushUnquoted();
      current += cmd[i + 1];
      inToken = true;
      i += 1;
      continue;
    }

    current += ch;
    unquotedChunk += ch;
    inToken = true;
  }

  if (quote !== null) {
    throw new InvalidForgeCommandError(`Invalid forge command: unclosed ${quote} quote.`);
  }

  flushUnquoted();
  if (inToken) {
    tokens.push(current);
  }

  return tokens;
}

function validateForgeScriptArgs(forgeScriptArgs: readonly string[]): void {
  let positionalCount = 0;
  let afterDoubleDash = false;

  for (let i = 0; i < forgeScriptArgs.length; i += 1) {
    const arg = forgeScriptArgs[i];

    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true;
      continue;
    }

    if (!afterDoubleDash && arg.startsWith('-') && arg !== '-') {
      if (VERBOSITY_FLAG_REGEX.test(arg)) {
        continue;
      }

      const eqIdx = arg.indexOf('=');
      if (eqIdx !== -1) {
        const flagName = arg.slice(0, eqIdx);
        const flagValue = arg.slice(eqIdx + 1);
        if (flagName === '--optimize') {
          if (flagValue !== 'true' && flagValue !== 'false') {
            throw new InvalidForgeCommandError(
              `Invalid value "${flagValue}" for flag "--optimize".`
            );
          }
          continue;
        }
        if (!ALLOWED_VALUE_FLAGS.has(flagName)) {
          throw new InvalidForgeCommandError(
            `Flag "${flagName}" is not allowed in forge commands.`
          );
        }
        continue;
      }

      if (ALLOWED_BOOLEAN_FLAGS.has(arg) || arg === '--optimize') {
        continue;
      }

      if (ALLOWED_VALUE_FLAGS.has(arg)) {
        if (i + 1 >= forgeScriptArgs.length) {
          throw new InvalidForgeCommandError(`Flag "${arg}" is missing its value.`);
        }
        if (forgeScriptArgs[i + 1].startsWith('-')) {
          throw new InvalidForgeCommandError(
            `Flag "${arg}" expects a value, got flag-like token "${forgeScriptArgs[i + 1]}".`
          );
        }
        i += 1;
        continue;
      }

      throw new InvalidForgeCommandError(`Flag "${arg}" is not allowed in forge commands.`);
    }

    positionalCount += 1;
  }

  if (positionalCount === 0) {
    throw new InvalidForgeCommandError(
      'Invalid forge command: missing script target after "forge script".'
    );
  }
}

export function validateForgeCommandParts(commandParts: readonly string[]): ParsedForgeCommand {
  if (commandParts.length === 0) {
    throw new InvalidForgeCommandError('Invalid forge command: no command provided to execute.');
  }
  for (const part of commandParts) {
    if (hasDisallowedControlChar(part)) {
      throw new InvalidForgeCommandError(
        'Invalid forge command: control characters and newlines are not allowed.'
      );
    }
  }

  const envAssignments: Record<string, string> = {};
  let index = 0;

  while (index < commandParts.length && commandParts[index].includes('=')) {
    const token = commandParts[index];
    const eqIdx = token.indexOf('=');
    const key = token.slice(0, eqIdx);
    const value = token.slice(eqIdx + 1);

    validateEnvAssignment(key, value);

    envAssignments[key] = value;
    index += 1;
  }

  if (index >= commandParts.length) {
    throw new InvalidForgeCommandError(
      'Invalid forge command: command missing after environment assignments.'
    );
  }

  const rest = commandParts.slice(index);
  let command: 'forge' | 'mise';
  let args: string[];
  let forgeScriptArgs: string[];

  if (rest[0] === 'forge' && rest[1] === 'script') {
    command = 'forge';
    args = rest.slice(1);
    forgeScriptArgs = rest.slice(2);
  } else if (
    rest[0] === 'mise' &&
    rest[1] === 'exec' &&
    rest[2] === '--' &&
    rest[3] === 'forge' &&
    rest[4] === 'script'
  ) {
    command = 'mise';
    args = rest.slice(1);
    forgeScriptArgs = rest.slice(5);
  } else {
    throw new InvalidForgeCommandError(
      `Disallowed command "${rest.slice(0, 2).join(' ')}": only "forge script" or "mise exec -- forge script" is allowed.`
    );
  }

  validateForgeScriptArgs(forgeScriptArgs);

  return { command, args, env: envAssignments, parts: [...commandParts] };
}

export function parseForgeCommand(cmd: string): ParsedForgeCommand {
  return validateForgeCommandParts(tokenizeForgeCommand(cmd));
}

function quoteIfNeeded(value: string, quoteEmpty: boolean, quoteLeadingHash: boolean): string {
  const needsQuote =
    (quoteEmpty && value.length === 0) ||
    /[\s'"\\]/.test(value) ||
    UNQUOTED_SHELL_META_REGEX.test(value) ||
    (quoteLeadingHash && value.startsWith('#'));
  return needsQuote ? `'${value.replace(/'/g, "'\\''")}'` : value;
}

export function formatForgeCommand(parts: readonly string[]): string {
  const formatted: string[] = [];
  let inEnvPrefix = true;

  for (const part of parts) {
    if (inEnvPrefix) {
      const eqIdx = part.indexOf('=');
      if (eqIdx > 0 && ENV_VAR_NAME_REGEX.test(part.slice(0, eqIdx))) {
        const key = part.slice(0, eqIdx);
        const value = part.slice(eqIdx + 1);
        formatted.push(`${key}=${quoteIfNeeded(value, false, false)}`);
        continue;
      }
      inEnvPrefix = false;
    }
    formatted.push(quoteIfNeeded(part, true, true));
  }

  return formatted.join(' ');
}
