import { type ChildProcess, spawn } from 'child_process';
import { createAbortError } from './abort';

const DEFAULT_KILL_GRACE_MS = 5000;
const OUTPUT_TAIL_CHARS = 2000;
const DEFAULT_MAX_STDOUT_CHARS = 16 * 1024 * 1024;
const DEFAULT_MAX_STDERR_CHARS = 1 * 1024 * 1024;
const MAX_TIMEOUT_MS = 2_147_483_647; // Max 32-bit signed int for Node.js setTimeout.

export type RunCommandOptions = {
  command: string;
  args: string[];
  cwd: string;
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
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

function killProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform !== 'win32' && child.pid) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === 'ESRCH') {
        return;
      }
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

class BoundedOutputBuffer {
  private chunks: string[] = [];
  private head = 0;
  private totalChars = 0;
  private _truncated = false;

  constructor(private readonly maxChars: number) {}

  get truncated(): boolean {
    return this._truncated;
  }

  append(chunk: string): void {
    if (chunk.length === 0) return;
    if (this.maxChars <= 0) {
      this._truncated = true;
      return;
    }
    if (chunk.length >= this.maxChars) {
      if (this.totalChars > 0 || chunk.length > this.maxChars) {
        this._truncated = true;
      }
      this.chunks = [chunk.slice(-this.maxChars)];
      this.head = 0;
      this.totalChars = this.maxChars;
      return;
    }
    this.chunks.push(chunk);
    this.totalChars += chunk.length;
    if (this.totalChars > this.maxChars) {
      this._truncated = true;
    }
    while (
      this.chunks.length - this.head > 1 &&
      this.totalChars - this.chunks[this.head].length >= this.maxChars
    ) {
      this.totalChars -= this.chunks[this.head].length;
      this.chunks[this.head] = '';
      this.head += 1;
    }
    if (this.head >= 1024 && this.head * 2 >= this.chunks.length) {
      this.chunks = this.chunks.slice(this.head);
      this.head = 0;
    }
  }

  toString(): string {
    if (this.totalChars === 0) return '';
    const active = this.head === 0 ? this.chunks : this.chunks.slice(this.head);
    const joined = active.length === 1 ? active[0] : active.join('');
    return joined.length > this.maxChars ? joined.slice(-this.maxChars) : joined;
  }
}

function formatTerminationError(
  command: string,
  timeoutMs: number,
  reason: TerminationReason,
  stdout: string,
  stderr: string,
  abortCause?: unknown
): Error {
  const details = [
    stdout ? `\nStdout: ${tailOutput(stdout)}` : '',
    stderr ? `\nStderr: ${tailOutput(stderr)}` : '',
  ].join('');
  const cause = reason === 'timeout' ? `timed out after ${timeoutMs}ms` : 'was aborted';
  const message = `Command "${command}" ${cause}.${details}`;
  if (reason === 'abort') {
    return createAbortError(message, abortCause !== undefined ? { cause: abortCause } : undefined);
  }
  return new Error(message);
}

/**
 * Spawns a command in its own process group (on POSIX) with bounded in-memory output,
 * AbortSignal cancellation, timeout escalation (SIGTERM -> SIGKILL + pipe destruction),
 * and best-effort process-group cleanup on process exit.
 */
export function runCommand({
  command,
  args,
  cwd,
  timeoutMs,
  env = process.env,
  killGraceMs = DEFAULT_KILL_GRACE_MS,
  signal,
  maxStdoutChars = DEFAULT_MAX_STDOUT_CHARS,
  maxStderrChars = DEFAULT_MAX_STDERR_CHARS,
}: RunCommandOptions): Promise<RunCommandResult> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
    return Promise.reject(
      new RangeError(`timeoutMs must be a finite number between 1 and ${MAX_TIMEOUT_MS}`)
    );
  }
  if (!Number.isFinite(killGraceMs) || killGraceMs < 0 || killGraceMs > MAX_TIMEOUT_MS) {
    return Promise.reject(
      new RangeError(`killGraceMs must be a finite number between 0 and ${MAX_TIMEOUT_MS}`)
    );
  }

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(formatTerminationError(command, timeoutMs, 'abort', '', '', signal.reason));
      return;
    }

    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });

    const stdout = new BoundedOutputBuffer(maxStdoutChars);
    const stderr = new BoundedOutputBuffer(maxStderrChars);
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
          stdout.toString(),
          stderr.toString(),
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
