import { type ChildProcess, spawn } from 'child_process';

const DEFAULT_KILL_GRACE_MS = 5000;
const OUTPUT_TAIL_CHARS = 2000;
const DEFAULT_MAX_STDOUT_CHARS = 16 * 1024 * 1024;
const DEFAULT_MAX_STDERR_CHARS = 1 * 1024 * 1024;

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

export function createAbortError(message: string): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

export function isAbortError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'name' in err &&
    (err as { name?: unknown }).name === 'AbortError'
  );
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
  stderr: string
): Error {
  const details = [
    stdout ? `\nStdout: ${tailOutput(stdout)}` : '',
    stderr ? `\nStderr: ${tailOutput(stderr)}` : '',
  ].join('');
  const cause = reason === 'timeout' ? `timed out after ${timeoutMs}ms` : 'was aborted';
  const message = `Command "${command}" ${cause}.${details}`;
  return reason === 'abort' ? createAbortError(message) : new Error(message);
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
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(formatTerminationError(command, timeoutMs, 'abort', '', ''));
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

    const onExit = () => {
      killProcessTree(child, 'SIGKILL');
    };
    const onAbort = () => terminate('abort');
    process.once('exit', onExit);
    signal?.addEventListener('abort', onAbort, { once: true });

    const cleanup = () => {
      clearTimeout(timeout);
      if (killTimeout) clearTimeout(killTimeout);
      process.off('exit', onExit);
      signal?.removeEventListener('abort', onAbort);
    };

    const rejectTerminated = (reason: TerminationReason) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        formatTerminationError(command, timeoutMs, reason, stdout.toString(), stderr.toString())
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
