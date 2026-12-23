import { type ChildProcess, type StdioOptions, spawn } from 'child_process';
import { createAbortError } from './abort';

const DEFAULT_KILL_GRACE_MS = 5000;
const DEFAULT_INTERACTIVE_ABORT_SETTLE_MS = 100;
const OUTPUT_TAIL_CHARS = 2000;
const DEFAULT_MAX_STDOUT_CHARS = 16 * 1024 * 1024;
const DEFAULT_MAX_STDERR_CHARS = 1 * 1024 * 1024;

const POSIX_BASE_ALLOWED_ENV_KEYS = new Set([
  // Standard POSIX runtime, terminal, locale, and temp paths
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'TMPDIR',
  'TMP',
  'TEMP',
  'TERM',
  'COLORTERM',
  'NO_COLOR',
  'LANG',
  'LANGUAGE',
  'LC_ALL',
  'LC_COLLATE',
  'LC_CTYPE',
  'LC_MESSAGES',
  'LC_MONETARY',
  'LC_NUMERIC',
  'LC_TIME',
  'LC_ADDRESS',
  'LC_IDENTIFICATION',
  'LC_MEASUREMENT',
  'LC_NAME',
  'LC_PAPER',
  'LC_TELEPHONE',
  'TZ',
  'CI',
  // CA bundles and HTTP proxy settings (explicit keys; excludes SSLKEYLOGFILE)
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  // Standard XDG base directories
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_RUNTIME_DIR',
  'XDG_CONFIG_DIRS',
  'XDG_DATA_DIRS',
]);

const WINDOWS_BASE_ALLOWED_ENV_KEYS_UPPER = new Set([
  ...[...POSIX_BASE_ALLOWED_ENV_KEYS].map(key => key.toUpperCase()),
  // Windows core process, shell, and user profile paths (matched case-insensitively on win32)
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'HOMEDRIVE',
  'HOMEPATH',
  'SYSTEMDRIVE',
]);

const PROXY_URL_ENV_KEYS_UPPER = new Set(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY']);

function hasUrlCredentials(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed.includes('://') ? trimmed : `http://${trimmed}`);
    return parsed.username.length > 0 || parsed.password.length > 0;
  } catch {
    return trimmed.includes('@');
  }
}

export type SubprocessEnv = Record<string, string | undefined>;

export type BuildSubprocessEnvOptions = {
  /** Additional host env keys to inherit on top of the OS base allowlist. */
  allowKeys?: Iterable<string>;
  /** Explicit env entries merged on top of the sanitized host env (`undefined` removes a key). */
  overrides?: SubprocessEnv;
  /** Host environment to read from (defaults to `process.env`). */
  sourceEnv?: SubprocessEnv;
  /** Platform rules for env key matching (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
};

/**
 * Builds a sanitized subprocess environment from a minimal OS allowlist (stripping ambient
 * secrets such as cloud credentials, API keys, toolchain tokens, and proxy URLs carrying
 * embedded userinfo), plus optional caller-approved host keys and explicit overrides.
 */
export function buildSubprocessEnv(options: BuildSubprocessEnvOptions = {}): SubprocessEnv {
  const { allowKeys, overrides, sourceEnv = process.env, platform = process.platform } = options;
  const isWin32 = platform === 'win32';
  const extraAllowedKeys = allowKeys
    ? new Set(isWin32 ? Array.from(allowKeys, key => key.toUpperCase()) : allowKeys)
    : undefined;
  const sanitized: SubprocessEnv = {};
  const win32KeysByUpper = isWin32 ? new Map<string, string>() : undefined;
  const baseAllowedKeys = isWin32
    ? WINDOWS_BASE_ALLOWED_ENV_KEYS_UPPER
    : POSIX_BASE_ALLOWED_ENV_KEYS;

  const applyEntry = (key: string, value: string | undefined) => {
    if (win32KeysByUpper) {
      const upper = key.toUpperCase();
      const existingKey = win32KeysByUpper.get(upper);
      if (existingKey !== undefined && existingKey !== key) {
        delete sanitized[existingKey];
      }
      if (value === undefined) {
        delete sanitized[key];
        win32KeysByUpper.delete(upper);
      } else {
        sanitized[key] = value;
        win32KeysByUpper.set(upper, key);
      }
    } else if (value === undefined) {
      delete sanitized[key];
    } else {
      sanitized[key] = value;
    }
  };

  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue;
    const lookupKey = isWin32 ? key.toUpperCase() : key;
    if (!baseAllowedKeys.has(lookupKey) && extraAllowedKeys?.has(lookupKey) !== true) {
      continue;
    }
    if (PROXY_URL_ENV_KEYS_UPPER.has(key.toUpperCase()) && hasUrlCredentials(value)) {
      console.warn(
        `⚠️ Omitting subprocess proxy env var "${key}" because it contains embedded credentials.`
      );
      continue;
    }
    applyEntry(key, value);
  }

  if (overrides) {
    for (const [key, value] of Object.entries(overrides)) {
      applyEntry(key, value);
    }
  }

  return sanitized;
}

export type RunCommandOptions = {
  command: string;
  args: string[];
  cwd: string;
  timeoutMs: number;
  /** Additional host env keys to inherit on top of the OS base allowlist. */
  allowEnvKeys?: Iterable<string>;
  /** Explicit env entries merged on top of the sanitized host env (`undefined` removes a key). */
  envOverrides?: SubprocessEnv;
  killGraceMs?: number;
  signal?: AbortSignal;
  maxStdoutChars?: number;
  maxStderrChars?: number;
};

export type RunCommandResult = {
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  code: number | null;
  signal: NodeJS.Signals | null;
};

export type RunInteractiveCommandOptions = {
  command: string;
  args?: readonly string[];
  cwd?: string;
  env?: SubprocessEnv;
  killGraceMs?: number;
  /** Grace window (ms) after an abnormal exit to let a concurrent parent AbortSignal fire (default: 100). */
  abortSettleMs?: number;
  signal?: AbortSignal;
};

export type RunInteractiveCommandResult = {
  code: number | null;
  signal: NodeJS.Signals | null;
};

type TerminationReason = 'timeout' | 'abort';

export class CommandTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CommandTimeoutError';
  }
}

function killChild(child: ChildProcess, signal: NodeJS.Signals, detached: boolean): void {
  if (detached && process.platform !== 'win32' && child.pid) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Fall through to child.kill if the process group is gone or inaccessible.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Best-effort teardown; ignore errors if the process already exited.
  }
}

const activeChildren = new Map<ChildProcess, boolean>();

function killAllActiveChildren(): void {
  for (const [child, detached] of activeChildren) {
    killChild(child, 'SIGKILL', detached);
  }
  activeChildren.clear();
}

function trackActiveChild(child: ChildProcess, detached: boolean): () => void {
  if (activeChildren.size === 0) {
    process.on('exit', killAllActiveChildren);
  }
  activeChildren.set(child, detached);
  return () => {
    if (!activeChildren.delete(child)) return;
    if (activeChildren.size === 0) {
      process.off('exit', killAllActiveChildren);
    }
  };
}

export function tailOutput(text: string): string {
  return text.length > OUTPUT_TAIL_CHARS ? `...${text.slice(-OUTPUT_TAIL_CHARS)}` : text;
}

class BoundedBuffer {
  private chunks: string[] = [];
  private length = 0;
  truncated = false;

  constructor(private readonly maxChars: number) {}

  append(chunk: string): void {
    if (chunk.length === 0) return;
    if (this.maxChars <= 0) {
      this.truncated = true;
      return;
    }
    if (chunk.length >= this.maxChars) {
      if (this.length > 0 || chunk.length > this.maxChars) {
        this.truncated = true;
      }
      this.chunks = [chunk.slice(-this.maxChars)];
      this.length = this.maxChars;
      return;
    }
    this.chunks.push(chunk);
    this.length += chunk.length;
    if (this.length <= this.maxChars) return;

    this.truncated = true;
    // Compact when buffered chars hit 2x cap for amortized O(1) appends.
    if (this.length >= this.maxChars * 2) {
      const kept = this.chunks.join('').slice(-this.maxChars);
      this.chunks = [kept];
      this.length = kept.length;
    }
  }

  toString(): string {
    if (this.length === 0) return '';
    const joined = this.chunks.length === 1 ? this.chunks[0] : this.chunks.join('');
    return joined.length > this.maxChars ? joined.slice(-this.maxChars) : joined;
  }

  tail(limit: number): string {
    const text = this.toString();
    if (!text || limit <= 0) return '';
    const sliced = text.length > limit ? text.slice(-limit) : text;
    return this.truncated || text.length > sliced.length ? `...${sliced}` : sliced;
  }
}

function formatTerminationError(
  command: string,
  timeoutMs: number,
  reason: TerminationReason,
  stdoutTail: string,
  stderrTail: string,
  abortCause?: unknown
): Error {
  const details = [
    stdoutTail ? `\nStdout: ${stdoutTail}` : '',
    stderrTail ? `\nStderr: ${stderrTail}` : '',
  ].join('');
  const cause = reason === 'timeout' ? `timed out after ${timeoutMs}ms` : 'was aborted';
  const message = `Command "${command}" ${cause}.${details}`;
  if (reason === 'abort') {
    return createAbortError(message, abortCause !== undefined ? { cause: abortCause } : undefined);
  }
  return new CommandTimeoutError(message);
}

type SpawnManagedChildOptions<T> = {
  command: string;
  args: readonly string[];
  cwd?: string;
  env?: SubprocessEnv;
  stdio: StdioOptions;
  detached: boolean;
  timeoutMs?: number;
  killGraceMs: number;
  signal?: AbortSignal;
  abortSettleMs?: number;
  onSpawn?: (child: ChildProcess) => void;
  onHardKill?: (child: ChildProcess) => void;
  formatTerminationError: (reason: TerminationReason, abortCause?: unknown) => Error;
  buildResult: (code: number | null, signal: NodeJS.Signals | null) => T;
};

function spawnManagedChild<T>({
  command,
  args,
  cwd,
  env,
  stdio,
  detached,
  timeoutMs,
  killGraceMs,
  signal,
  abortSettleMs,
  onSpawn,
  onHardKill,
  formatTerminationError: makeTerminationError,
  buildResult,
}: SpawnManagedChildOptions<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(makeTerminationError('abort', signal.reason));
      return;
    }

    const child = spawn(command, [...args], {
      cwd,
      env: env as NodeJS.ProcessEnv | undefined,
      stdio,
      detached,
      shell: false,
    });
    onSpawn?.(child);

    let settled = false;
    let childClosed = false;
    let terminationReason: TerminationReason | null = null;
    let timeout: NodeJS.Timeout | undefined;
    let killTimeout: NodeJS.Timeout | undefined;
    let abortSettleTimeout: NodeJS.Timeout | undefined;

    const untrackChild = trackActiveChild(child, detached);

    const cleanup = () => {
      if (timeout) clearTimeout(timeout);
      if (killTimeout) clearTimeout(killTimeout);
      if (abortSettleTimeout) clearTimeout(abortSettleTimeout);
      untrackChild();
      signal?.removeEventListener('abort', onAbort);
    };

    const rejectTerminated = (reason: TerminationReason) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(makeTerminationError(reason, reason === 'abort' ? signal?.reason : undefined));
    };

    const terminate = (reason: TerminationReason) => {
      if (settled || terminationReason) return;
      terminationReason = reason;
      if (timeout) clearTimeout(timeout);
      if (childClosed) {
        rejectTerminated(reason);
        return;
      }
      killChild(child, 'SIGTERM', detached);
      killTimeout = setTimeout(() => {
        if (settled) return;
        killChild(child, 'SIGKILL', detached);
        onHardKill?.(child);
        rejectTerminated(reason);
      }, killGraceMs);
    };

    const onAbort = () => terminate('abort');
    signal?.addEventListener('abort', onAbort, { once: true });

    if (timeoutMs !== undefined) {
      timeout = setTimeout(() => {
        terminate('timeout');
      }, timeoutMs);
    }

    child.on('error', err => {
      if (settled) return;
      if (terminationReason) {
        rejectTerminated(terminationReason);
        return;
      }
      if (signal?.aborted) {
        rejectTerminated('abort');
        return;
      }
      settled = true;
      cleanup();
      reject(new Error(`Failed to start "${command}": ${err.message}`, { cause: err }));
    });

    child.on('close', (code, exitSignal) => {
      if (settled) return;
      childClosed = true;
      if (terminationReason) {
        if (detached) {
          killChild(child, 'SIGKILL', detached);
        }
        rejectTerminated(terminationReason);
        return;
      }
      if (signal?.aborted) {
        rejectTerminated('abort');
        return;
      }
      // For non-detached interactive children, terminal Ctrl-C delivers SIGINT to both the
      // child and this process concurrently. Whether the child dies by signal or catches
      // SIGINT and exits non-zero, give the parent AbortSignal a brief window to fire first.
      if (signal && abortSettleMs && abortSettleMs > 0 && (code !== 0 || exitSignal !== null)) {
        if (timeout) clearTimeout(timeout);
        untrackChild();
        abortSettleTimeout = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(buildResult(code, exitSignal));
        }, abortSettleMs);
        return;
      }
      settled = true;
      cleanup();
      resolve(buildResult(code, exitSignal));
    });
  });
}

/**
 * Spawns a command in its own process group (on POSIX) with bounded in-memory output,
 * AbortSignal cancellation, timeout escalation (SIGTERM -> SIGKILL + pipe destruction),
 * and best-effort process-group cleanup on process exit.
 *
 * Because POSIX children run in a detached process group, terminal SIGINT is not forwarded
 * to them automatically; CLI entrypoints should wrap calls with `runWithShutdownSignals`.
 * During timeout or abort teardown, if the direct child exits and closes stdio before
 * `killGraceMs` elapses, any remaining processes in its process group are immediately
 * reaped with SIGKILL rather than waiting out the full grace window.
 *
 * Spawns with a sanitized allowlist environment (`buildSubprocessEnv`) rather than inheriting
 * `process.env`; pass `allowEnvKeys` for extra host keys and `envOverrides` for explicit entries.
 */
export function runCommand({
  command,
  args,
  cwd,
  timeoutMs,
  allowEnvKeys,
  envOverrides,
  killGraceMs = DEFAULT_KILL_GRACE_MS,
  signal,
  maxStdoutChars = DEFAULT_MAX_STDOUT_CHARS,
  maxStderrChars = DEFAULT_MAX_STDERR_CHARS,
}: RunCommandOptions): Promise<RunCommandResult> {
  const stdout = new BoundedBuffer(maxStdoutChars);
  const stderr = new BoundedBuffer(maxStderrChars);

  return spawnManagedChild({
    command,
    args,
    cwd,
    env: buildSubprocessEnv({ allowKeys: allowEnvKeys, overrides: envOverrides }),
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    timeoutMs,
    killGraceMs,
    signal,
    onSpawn: child => {
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        stdout.append(chunk);
      });
      child.stderr?.on('data', (chunk: string) => {
        stderr.append(chunk);
      });
    },
    onHardKill: child => {
      child.stdout?.destroy();
      child.stderr?.destroy();
    },
    formatTerminationError: (reason, abortCause) =>
      formatTerminationError(
        command,
        timeoutMs,
        reason,
        stdout.tail(OUTPUT_TAIL_CHARS),
        stderr.tail(OUTPUT_TAIL_CHARS),
        abortCause
      ),
    buildResult: (code, exitSignal) => ({
      stdout: stdout.toString(),
      stderr: stderr.toString(),
      stdoutTruncated: stdout.truncated,
      stderrTruncated: stderr.truncated,
      code,
      signal: exitSignal,
    }),
  });
}

/**
 * Spawns an interactive command with inherited stdio (`shell: false`, `detached: false`),
 * AbortSignal cancellation (`SIGTERM` -> `SIGKILL` after `killGraceMs`), and best-effort
 * cleanup on process exit so a repeat shutdown signal does not orphan the child.
 *
 * Because a non-detached child shares the foreground process group, terminal Ctrl-C delivers
 * SIGINT to parent and child concurrently. When `signal` is provided and the child exits
 * abnormally (non-zero code or signal death), resolution waits up to `abortSettleMs`
 * (default 100ms) so a concurrent parent abort resolves as an `AbortError` instead of a child error.
 *
 * Unlike `runCommand`, interactive user-invoked CLIs (for example `ottr-cli`) inherit `process.env`
 * by default unless `env` is explicitly passed.
 */
export function runInteractiveCommand({
  command,
  args = [],
  cwd,
  env = process.env,
  killGraceMs = DEFAULT_KILL_GRACE_MS,
  abortSettleMs = DEFAULT_INTERACTIVE_ABORT_SETTLE_MS,
  signal,
}: RunInteractiveCommandOptions): Promise<RunInteractiveCommandResult> {
  return spawnManagedChild({
    command,
    args,
    cwd,
    env,
    stdio: 'inherit',
    detached: false,
    killGraceMs,
    signal,
    abortSettleMs,
    formatTerminationError: (_reason, abortCause) =>
      createAbortError(
        `Command "${command}" was aborted.`,
        abortCause !== undefined ? { cause: abortCause } : undefined
      ),
    buildResult: (code, exitSignal) => ({ code, signal: exitSignal }),
  });
}
