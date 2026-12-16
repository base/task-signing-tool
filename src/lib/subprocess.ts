import { type ChildProcess, spawn } from 'child_process';
import { createAbortError } from './abort';

const DEFAULT_KILL_GRACE_MS = 5000;
const OUTPUT_TAIL_CHARS = 2000;
const DEFAULT_MAX_STDOUT_CHARS = 16 * 1024 * 1024;
const DEFAULT_MAX_STDERR_CHARS = 1 * 1024 * 1024;

const ALLOWED_SUBPROCESS_ENV_KEYS = new Set([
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
  'TZ',
  'NODE_EXTRA_CA_CERTS',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
]);

const ALLOWED_SUBPROCESS_ENV_PREFIXES = ['LC_', 'XDG_', 'SSL_', 'MISE_', 'FOUNDRY_'] as const;

function isAllowedSubprocessEnvKey(key: string): boolean {
  return (
    ALLOWED_SUBPROCESS_ENV_KEYS.has(key) ||
    ALLOWED_SUBPROCESS_ENV_PREFIXES.some(prefix => key.startsWith(prefix))
  );
}

/**
 * Builds a sanitized subprocess environment from an explicit toolchain allowlist
 * (stripping ambient secrets such as cloud credentials and API tokens) and merges
 * explicit caller overrides on top.
 */
export type SubprocessEnv = Record<string, string | undefined>;

export function buildSubprocessEnv(
  overrides?: SubprocessEnv,
  sourceEnv: SubprocessEnv = process.env
): SubprocessEnv {
  const sanitized: SubprocessEnv = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value !== undefined && isAllowedSubprocessEnvKey(key)) {
      sanitized[key] = value;
    }
  }
  if (overrides) {
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) {
        delete sanitized[key];
      } else {
        sanitized[key] = value;
      }
    }
  }
  return sanitized;
}

export type RunCommandOptions = {
  command: string;
  args: string[];
  cwd: string;
  timeoutMs: number;
  env?: SubprocessEnv;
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

type TerminationReason = 'timeout' | 'abort';

export class CommandTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CommandTimeoutError';
  }
}

function killProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform !== 'win32' && child.pid) {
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

const activeChildren = new Set<ChildProcess>();

function killAllActiveChildren(): void {
  for (const child of activeChildren) {
    killProcessTree(child, 'SIGKILL');
  }
  activeChildren.clear();
}

function trackActiveChild(child: ChildProcess): () => void {
  if (activeChildren.size === 0) {
    process.on('exit', killAllActiveChildren);
  }
  activeChildren.add(child);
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

/**
 * Spawns a command in its own process group (on POSIX) with bounded in-memory output,
 * a sanitized toolchain environment by default (`buildSubprocessEnv()`),
 * AbortSignal cancellation, timeout escalation (SIGTERM -> SIGKILL + pipe destruction),
 * and best-effort process-group cleanup on process exit.
 *
 * Because POSIX children run in a detached process group, terminal SIGINT is not forwarded
 * to them automatically; CLI entrypoints should wrap calls with `runWithShutdownSignals`.
 * During timeout or abort teardown, if the direct child exits and closes stdio before
 * `killGraceMs` elapses, any remaining processes in its process group are immediately
 * reaped with SIGKILL rather than waiting out the full grace window.
 */
export function runCommand({
  command,
  args,
  cwd,
  timeoutMs,
  env = buildSubprocessEnv(),
  killGraceMs = DEFAULT_KILL_GRACE_MS,
  signal,
  maxStdoutChars = DEFAULT_MAX_STDOUT_CHARS,
  maxStderrChars = DEFAULT_MAX_STDERR_CHARS,
}: RunCommandOptions): Promise<RunCommandResult> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(formatTerminationError(command, timeoutMs, 'abort', '', '', signal.reason));
      return;
    }

    const child = spawn(command, args, {
      cwd,
      env: env as NodeJS.ProcessEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      shell: false,
    });

    const stdout = new BoundedBuffer(maxStdoutChars);
    const stderr = new BoundedBuffer(maxStderrChars);
    let settled = false;
    let terminationReason: TerminationReason | null = null;
    let killTimeout: NodeJS.Timeout | undefined;

    const untrackChild = trackActiveChild(child);
    const onAbort = () => terminate('abort');
    signal?.addEventListener('abort', onAbort, { once: true });

    const cleanup = () => {
      clearTimeout(timeout);
      if (killTimeout) clearTimeout(killTimeout);
      untrackChild();
      signal?.removeEventListener('abort', onAbort);
    };

    const rejectTerminated = (reason: TerminationReason) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        formatTerminationError(
          command,
          timeoutMs,
          reason,
          stdout.tail(OUTPUT_TAIL_CHARS),
          stderr.tail(OUTPUT_TAIL_CHARS),
          reason === 'abort' ? signal?.reason : undefined
        )
      );
    };

    const terminate = (reason: TerminationReason) => {
      if (settled || terminationReason) return;
      terminationReason = reason;
      clearTimeout(timeout);
      killProcessTree(child, 'SIGTERM');
      killTimeout = setTimeout(() => {
        if (settled) return;
        killProcessTree(child, 'SIGKILL');
        child.stdout?.destroy();
        child.stderr?.destroy();
        rejectTerminated(reason);
      }, killGraceMs);
    };

    const timeout = setTimeout(() => {
      terminate('timeout');
    }, timeoutMs);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout.append(chunk);
    });
    child.stderr.on('data', (chunk: string) => {
      stderr.append(chunk);
    });

    child.on('error', err => {
      cleanup();
      if (settled) return;
      settled = true;
      reject(new Error(`Failed to start "${command}": ${err.message}`, { cause: err }));
    });

    child.on('close', (code, exitSignal) => {
      if (settled) return;
      if (terminationReason) {
        killProcessTree(child, 'SIGKILL');
        rejectTerminated(terminationReason);
        return;
      }
      settled = true;
      cleanup();
      resolve({
        stdout: stdout.toString(),
        stderr: stderr.toString(),
        stdoutTruncated: stdout.truncated,
        stderrTruncated: stderr.truncated,
        code,
        signal: exitSignal,
      });
    });
  });
}
