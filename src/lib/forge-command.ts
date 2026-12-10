/**
 * Parser, validator, and formatter for `forge script` commands stored in
 * Validation profiles or passed via `--forge-cmd`.
 *
 * Threat model: `StateDiffClient` spawns processes without a shell (`shell: false`),
 * and Task Origin signatures remain the primary integrity boundary (note `make deps`,
 * `mise.toml`, and `foundry.toml` profiles also live in the task repository).
 *
 * Defense-in-depth layers:
 * - Binary & CLI flags: fail-closed allowlist (`forge script` or `mise exec -- forge script`
 *   with simulation-safe flags only; `--rpc-url`/`--fork-url`/`-f` restricted to http(s)/ws(s)).
 * - Script target `<PATH>`: rejects empty, malformed, and absolute paths (relative containment
 *   within `allowedDir`, including symlinks, is enforced in `StateDiffClient.simulate`).
 * - Environment variables: because task Solidity scripts read arbitrary task-specific `vm.env*`
 *   variables, non-`FOUNDRY_*` vars use an uppercase denylist for OS/loader/TLS/proxy, `mise`/forge
 *   toolchain, and Foundry wallet/KMS/verifier variables, while `FOUNDRY_*` is inverted to an explicit
 *   allowlist of constrained build/profile variables.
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
  scriptTarget: string;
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
  ['FOUNDRY_SOLC_VERSION', /^\d+\.\d+\.\d+(?:\+commit\.[0-9a-fA-F]+)?$/],
  ['FOUNDRY_OPTIMIZER', /^(?:true|false)$/],
  ['FOUNDRY_OPTIMIZER_RUNS', /^\d+$/],
  ['FOUNDRY_BYTECODE_HASH', /^(?:none|ipfs|bzzr1)$/],
  ['FOUNDRY_EVM_VERSION', /^[A-Za-z0-9_]+$/],
  ['FOUNDRY_VIA_IR', /^(?:true|false)$/],
]);

const DENIED_ENV_VARS = new Set([
  // OS process, shell, temp, proxy, and TLS trust settings
  'PATH',
  'HOME',
  'SHELL',
  'ENV',
  'BASH_ENV',
  'ZDOTDIR',
  'IFS',
  'TMPDIR',
  'TMP',
  'TEMP',
  'TEMPDIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'FTP_PROXY',
  'SOCKS_PROXY',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'SSLKEYLOGFILE',
  'ACCEPT_INVALID_CERTS',
  // Runtime/interpreter hijack and mise toolchain resolution variables
  'NODE_OPTIONS',
  'NODE_EXTRA_CA_CERTS',
  'NODE_PATH',
  'PYTHONSTARTUP',
  'PYTHONPATH',
  'PYTHONHOME',
  'PERL5OPT',
  'PERL5LIB',
  'RUBYOPT',
  'RUBYLIB',
  'TOOL_VERSIONS_FILENAME',
  'CARGO_HOME',
  'RUSTUP_HOME',
  // Compiler, RPC, wallet, and verifier bindings read by forge/Foundry
  'SOLC',
  'ETHERSCAN_API_KEY',
  'ETH_RPC_URL',
  'ETH_RPC_JWT_SECRET',
  'ETH_RPC_HEADERS',
  'ETH_PRIVATE_KEY',
  'ETH_KEYSTORE',
  'ETH_KEYSTORE_ACCOUNT',
  'ETH_KEYSTORE_PATH',
  'ETH_PASSWORD',
  'ETH_FROM',
  'ETH_GAS_PRICE',
  'ETH_PRIORITY_GAS_PRICE',
  'ETH_TIMEOUT',
  'ETH_LEDGER',
  'ETH_TREZOR',
  'ETH_MNEMONIC',
  'ETH_MNEMONIC_INDEX',
  'ETH_HD_PATH',
  'VERIFIER_URL',
  'VERIFIER_API_KEY',
  'VERIFIER_TYPE',
]);

const DENIED_ENV_VAR_PREFIXES = [
  'LD_',
  'DYLD_',
  'OPENSSL_',
  'CURL_',
  'SSH_',
  'XDG_',
  'MISE_',
  'RTX_',
  'ASDF_',
  'GIT_',
  'DAPP_',
  'FOUNDRY_',
  'FORGE_',
  'SOLC_',
  'SVM_',
  'AWS_',
  'GCP_',
  'GOOGLE_',
  'TURNKEY_',
] as const;

const RPC_URL_FLAGS = new Set(['--rpc-url', '--fork-url', '-f']);
const ALLOWED_RPC_PROTOCOLS = new Set(['http:', 'https:', 'ws:', 'wss:']);

/**
 * Fail-closed allowlist of simulation-safe `forge script` boolean flags.
 * Excludes execution/signing/broadcast/FFI/project-escape/interactive flags
 * (`--ffi`, `--broadcast`, `--resume`, `--unlocked`, `--ledger`, `--trezor`,
 * `--aws`, `--gcp`, `--turnkey`, `--debug`, `--verify`, `--hardhat`, etc.).
 */
const ALLOWED_BOOLEAN_FLAGS = new Set([
  '--json',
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
  '--always-use-create-2-factory',
  '--no-metadata',
  '--dynamic-test-linking',
]);

/**
 * Fail-closed allowlist of single-value, simulation-safe `forge script` flags.
 * Excludes variadic flags (`--skip`), compiler substitution (`--use`), path/config escape (`--root`,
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
  '--gas-price',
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
  '--color',
  '--ignored-error-codes',
  '--create2-deployer',
  '--revert-strings',
  '--deny',
  '-D',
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

function validateFlagValue(flagName: string, value: string): void {
  if (!RPC_URL_FLAGS.has(flagName)) {
    return;
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new InvalidForgeCommandError(
      `Invalid value "${value}" for flag "${flagName}": expected an http(s) or ws(s) URL.`
    );
  }
  if (!ALLOWED_RPC_PROTOCOLS.has(parsed.protocol)) {
    throw new InvalidForgeCommandError(
      `Invalid URL scheme "${parsed.protocol}" for flag "${flagName}": only http(s) and ws(s) are allowed.`
    );
  }
}

function validateScriptTarget(target: string): void {
  if (target.length === 0) {
    throw new InvalidForgeCommandError('Invalid forge command: script target cannot be empty.');
  }
  if (target.startsWith('/') || target.startsWith('\\') || /^[A-Za-z]:[\\/]/.test(target)) {
    throw new InvalidForgeCommandError(
      `Invalid script target "${target}": absolute paths are not allowed.`
    );
  }
  const colonIdx = target.indexOf(':');
  if (colonIdx !== -1) {
    const filePart = target.slice(0, colonIdx);
    const contractPart = target.slice(colonIdx + 1);
    if (!filePart || !contractPart || contractPart.includes(':')) {
      throw new InvalidForgeCommandError(
        `Invalid script target "${target}": expected "<path>:<ContractName>".`
      );
    }
  }
  const filePart = extractScriptFilePath(target);
  if (filePart === '-' || filePart === '.' || filePart === '..') {
    throw new InvalidForgeCommandError(
      `Invalid script target "${target}": must be a script path or contract name.`
    );
  }
}

/**
 * Extracts the path/filename portion of a validated `forge script` target (stripping any
 * `:ContractName` suffix) so containment checks also catch extensionless files and symlinks.
 */
export function extractScriptFilePath(scriptTarget: string): string {
  const colonIdx = scriptTarget.indexOf(':');
  return colonIdx === -1 ? scriptTarget : scriptTarget.slice(0, colonIdx);
}

function validateForgeScriptArgs(forgeScriptArgs: readonly string[]): string {
  let scriptTarget: string | null = null;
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
        validateFlagValue(flagName, flagValue);
        continue;
      }

      if (arg === '--optimize') {
        // Foundry's clap parser defines `--optimize [<OPTIMIZE>]` with optional `true|false`,
        // consuming the next non-flag token if present.
        const next = forgeScriptArgs[i + 1];
        if (next !== undefined && !next.startsWith('-')) {
          if (next !== 'true' && next !== 'false') {
            throw new InvalidForgeCommandError(
              `Invalid value "${next}" for flag "--optimize" (expected "true" or "false").`
            );
          }
          i += 1;
        }
        continue;
      }

      if (ALLOWED_BOOLEAN_FLAGS.has(arg)) {
        continue;
      }

      if (ALLOWED_VALUE_FLAGS.has(arg)) {
        if (i + 1 >= forgeScriptArgs.length) {
          throw new InvalidForgeCommandError(`Flag "${arg}" is missing its value.`);
        }
        const flagValue = forgeScriptArgs[i + 1];
        if (flagValue.startsWith('-')) {
          throw new InvalidForgeCommandError(
            `Flag "${arg}" expects a value, got flag-like token "${flagValue}".`
          );
        }
        validateFlagValue(arg, flagValue);
        i += 1;
        continue;
      }

      throw new InvalidForgeCommandError(`Flag "${arg}" is not allowed in forge commands.`);
    }

    if (scriptTarget === null) {
      validateScriptTarget(arg);
      scriptTarget = arg;
    }
  }

  if (scriptTarget === null) {
    throw new InvalidForgeCommandError(
      'Invalid forge command: missing script target after "forge script".'
    );
  }

  return scriptTarget;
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

  const scriptTarget = validateForgeScriptArgs(forgeScriptArgs);

  return { command, args, env: envAssignments, parts: [...commandParts], scriptTarget };
}

export function parseForgeCommand(cmd: string): ParsedForgeCommand {
  return validateForgeCommandParts(tokenizeForgeCommand(cmd));
}

/**
 * Ensures the parsed `forge script` command has at least `minLevel` verbosity before any `--`
 * positional separator, returning a new `ParsedForgeCommand` without mutating `parsed`.
 */
export function ensureForgeVerbosity(
  parsed: ParsedForgeCommand,
  minLevel: 1 | 2 | 3 | 4 | 5 = 4
): { command: ParsedForgeCommand; added: boolean } {
  const envCount = parsed.parts.length - parsed.args.length - 1;
  const scriptArgsStart = envCount + 1 + (parsed.command === 'mise' ? 4 : 1);
  const doubleDashIdx = parsed.parts.indexOf('--', scriptArgsStart);
  const flagsEnd = doubleDashIdx === -1 ? parsed.parts.length : doubleDashIdx;

  let verbosity = 0;
  let lastVerbosityIdx = -1;
  for (let i = scriptArgsStart; i < flagsEnd; i += 1) {
    if (VERBOSITY_FLAG_REGEX.test(parsed.parts[i])) {
      verbosity += parsed.parts[i].length - 1;
      lastVerbosityIdx = i;
    }
  }

  if (verbosity >= minLevel) {
    return {
      command: {
        ...parsed,
        args: [...parsed.args],
        env: { ...parsed.env },
        parts: [...parsed.parts],
      },
      added: false,
    };
  }

  const nextParts = [...parsed.parts];
  const deficit = minLevel - verbosity;
  if (lastVerbosityIdx !== -1) {
    const existing = nextParts[lastVerbosityIdx].length - 1;
    nextParts[lastVerbosityIdx] = `-${'v'.repeat(existing + deficit)}`;
  } else {
    nextParts.splice(flagsEnd, 0, `-${'v'.repeat(minLevel)}`);
  }
  return {
    command: {
      ...parsed,
      args: nextParts.slice(envCount + 1),
      env: { ...parsed.env },
      parts: nextParts,
    },
    added: true,
  };
}

/**
 * Sets or replaces an environment variable assignment in the leading env prefix of a validated
 * `forge script` command, returning a new `ParsedForgeCommand` without mutating `parsed`.
 */
export function setForgeCommandEnv(
  parsed: ParsedForgeCommand,
  key: string,
  value: string
): ParsedForgeCommand {
  if (hasDisallowedControlChar(value)) {
    throw new InvalidForgeCommandError(
      'Invalid forge command: control characters and newlines are not allowed.'
    );
  }
  validateEnvAssignment(key, value);

  const envCount = parsed.parts.length - parsed.args.length - 1;
  const assignment = `${key}=${value}`;
  const nextEnv: string[] = [];
  let replaced = false;

  for (let i = 0; i < envCount; i += 1) {
    const eqIdx = parsed.parts[i].indexOf('=');
    if (parsed.parts[i].slice(0, eqIdx) === key) {
      if (!replaced) {
        nextEnv.push(assignment);
        replaced = true;
      }
      continue;
    }
    nextEnv.push(parsed.parts[i]);
  }

  if (!replaced) {
    nextEnv.unshift(assignment);
  }

  return {
    ...parsed,
    args: [...parsed.args],
    env: { ...parsed.env, [key]: value },
    parts: [...nextEnv, ...parsed.parts.slice(envCount)],
  };
}

function quoteIfNeeded(value: string, quoteEmpty: boolean, quoteLeadingHash: boolean): string {
  const needsQuote =
    (quoteEmpty && value.length === 0) ||
    /[\s'"\\$]/.test(value) ||
    UNQUOTED_SHELL_META_REGEX.test(value) ||
    (quoteLeadingHash && value.startsWith('#'));
  return needsQuote ? `'${value.replace(/'/g, "'\\''")}'` : value;
}

export function formatForgeCommand(parsed: ParsedForgeCommand): string {
  const envCount = parsed.parts.length - parsed.args.length - 1;
  const formatted: string[] = [];

  for (let i = 0; i < parsed.parts.length; i += 1) {
    const part = parsed.parts[i];
    if (i < envCount) {
      const eqIdx = part.indexOf('=');
      const key = part.slice(0, eqIdx);
      const value = part.slice(eqIdx + 1);
      formatted.push(`${key}=${quoteIfNeeded(value, false, false)}`);
      continue;
    }
    formatted.push(quoteIfNeeded(part, true, true));
  }

  return formatted.join(' ');
}
