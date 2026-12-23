import { describe, expect, it, jest } from '@jest/globals';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { isAbortError } from '../abort';
import {
  buildSubprocessEnv,
  CommandTimeoutError,
  runCommand,
  runInteractiveCommand,
  tailOutput,
} from '../subprocess';
import { waitForFile, waitForPidFile, waitForProcessExit } from './process-helpers';

describe('runCommand', () => {
  it('rejects cleanly when spawning a nonexistent binary (ENOENT)', async () => {
    await expect(
      runCommand({
        command: 'definitely-not-a-real-binary-xyz-12345',
        args: [],
        cwd: process.cwd(),
        timeoutMs: 5000,
      })
    ).rejects.toThrow(/ENOENT/);
  });

  it('reports signal when a child is terminated externally', async () => {
    const result = await runCommand({
      command: '/bin/sh',
      args: ['-c', 'kill -TERM $$'],
      cwd: process.cwd(),
      timeoutMs: 5000,
    });
    expect(result.code).toBeNull();
    expect(result.signal).toBe('SIGTERM');
  });

  it('cleans up its exit listener on settle and never installs process signal listeners', async () => {
    const beforeExit = process.listenerCount('exit');
    const beforeInt = process.listenerCount('SIGINT');
    const beforeTerm = process.listenerCount('SIGTERM');
    const beforeHup = process.listenerCount('SIGHUP');

    const result = await runCommand({
      command: 'node',
      args: ['-e', 'process.stdout.write("ok")'],
      cwd: process.cwd(),
      timeoutMs: 5000,
    });

    expect(result).toEqual({
      stdout: 'ok',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      code: 0,
      signal: null,
    });
    expect(process.listenerCount('exit')).toBe(beforeExit);
    expect(process.listenerCount('SIGINT')).toBe(beforeInt);
    expect(process.listenerCount('SIGTERM')).toBe(beforeTerm);
    expect(process.listenerCount('SIGHUP')).toBe(beforeHup);
  });

  it('settles on SIGTERM before killGraceMs and includes truncated output tail', async () => {
    const startedAt = Date.now();
    let caught: unknown;
    try {
      await runCommand({
        command: '/bin/sh',
        args: [
          '-c',
          's="xxxxxxxxxx"; s="$s$s$s$s$s$s$s$s$s$s"; s="$s$s$s$s$s"; s="$s$s$s$s$s"; printf "%sTAIL_MARKER\\n" "$s" >&2; exec sleep 60',
        ],
        cwd: process.cwd(),
        timeoutMs: 800,
        killGraceMs: 10_000,
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught).toBeInstanceOf(CommandTimeoutError);
    expect(isAbortError(caught)).toBe(false);
    const errorMessage = (caught as Error).message;
    expect(errorMessage).toMatch(/timed out after 800ms/);
    expect(errorMessage).toContain('Stderr: ...');
    expect(errorMessage).toContain('TAIL_MARKER');
    expect(Date.now() - startedAt).toBeLessThan(5000);
  });

  it('escalates to SIGKILL on the process group and kills orphaned grandchildren', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'subprocess-sigkill-'));
    const pidFile = path.join(tempDir, 'grandchild.pid');
    let grandchildPid: number | undefined;
    try {
      const runPromise = runCommand({
        command: '/bin/sh',
        args: [
          '-c',
          'trap "" TERM; sleep 60 & echo $! > "$1.tmp" && mv "$1.tmp" "$1"; wait',
          '_',
          pidFile,
        ],
        cwd: process.cwd(),
        timeoutMs: 1200,
        killGraceMs: 150,
      });
      const settledEarly = runPromise.then(
        () => {
          throw new Error('runCommand resolved before grandchild PID file was written');
        },
        err => {
          throw new Error(
            `runCommand rejected before grandchild PID file was written: ${String(err)}`
          );
        }
      );
      void settledEarly.catch(() => {});
      grandchildPid = await Promise.race([waitForPidFile(pidFile), settledEarly]);
      await expect(runPromise).rejects.toThrow(/timed out after 1200ms/);
      await expect(waitForProcessExit(grandchildPid)).resolves.toBe(true);
    } finally {
      if (grandchildPid) {
        try {
          process.kill(grandchildPid, 'SIGKILL');
        } catch {
          // Already terminated.
        }
      }
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('kills SIGTERM-ignoring grandchildren even when the direct child exits and closes stdio first', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'subprocess-orphan-'));
    const pidFile = path.join(tempDir, 'grandchild.pid');
    const controller = new AbortController();
    let grandchildPid: number | undefined;
    try {
      const runPromise = runCommand({
        command: '/bin/sh',
        args: [
          '-c',
          'sh -c \'trap "" TERM; echo $$ > "$1.tmp" && mv "$1.tmp" "$1"; exec sleep 60\' _ "$1" >/dev/null 2>&1 & exec sleep 60',
          '_',
          pidFile,
        ],
        cwd: process.cwd(),
        timeoutMs: 10_000,
        killGraceMs: 10_000,
        signal: controller.signal,
      });
      void runPromise.catch(() => {});
      grandchildPid = await waitForPidFile(pidFile);
      const startedAt = Date.now();
      controller.abort();
      await expect(runPromise).rejects.toThrow(/was aborted/);
      expect(Date.now() - startedAt).toBeLessThan(5000);
      await expect(waitForProcessExit(grandchildPid)).resolves.toBe(true);
    } finally {
      if (grandchildPid) {
        try {
          process.kill(grandchildPid, 'SIGKILL');
        } catch {
          // Already terminated.
        }
      }
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('bounds buffered stdout and stderr and reports truncation flags', async () => {
    const result = await runCommand({
      command: 'node',
      args: [
        '-e',
        "process.stdout.write('a'.repeat(500) + 'OUT_END'); process.stderr.write('b'.repeat(500) + 'ERR_END');",
      ],
      cwd: process.cwd(),
      timeoutMs: 5000,
      maxStdoutChars: 64,
      maxStderrChars: 32,
    });
    expect(result.code).toBe(0);
    expect(result.stdout.length).toBe(64);
    expect(result.stdout.endsWith('OUT_END')).toBe(true);
    expect(result.stdoutTruncated).toBe(true);
    expect(result.stderr.length).toBe(32);
    expect(result.stderr.endsWith('ERR_END')).toBe(true);
    expect(result.stderrTruncated).toBe(true);
  });

  it('does not mark output truncated when it fits exactly within the limit', async () => {
    const result = await runCommand({
      command: 'node',
      args: ['-e', "process.stdout.write('12345678')"],
      cwd: process.cwd(),
      timeoutMs: 5000,
      maxStdoutChars: 8,
    });
    expect(result.stdout).toBe('12345678');
    expect(result.stdoutTruncated).toBe(false);
    expect(result.stderrTruncated).toBe(false);
  });

  it('keeps the exact tail across many streamed chunks exceeding compaction threshold', async () => {
    const result = await runCommand({
      command: 'node',
      args: [
        '-e',
        'let i = 0; function next() { if (i >= 1500) return; process.stdout.write(String(i++).padStart(4, "0") + "\\n"); setImmediate(next); } next();',
      ],
      cwd: process.cwd(),
      timeoutMs: 5000,
      maxStdoutChars: 100,
    });
    expect(result.code).toBe(0);
    expect(result.stdout.length).toBe(100);
    expect(result.stdout.endsWith('1498\n1499\n')).toBe(true);
    expect(result.stdoutTruncated).toBe(true);
  });

  it('shares a single exit listener across many concurrent commands', async () => {
    const beforeExit = process.listenerCount('exit');
    const runs = Array.from({ length: 12 }, () =>
      runCommand({
        command: '/bin/sh',
        args: ['-c', 'sleep 0.1; printf ok'],
        cwd: process.cwd(),
        timeoutMs: 5000,
      })
    );
    expect(process.listenerCount('exit')).toBe(beforeExit + 1);
    const results = await Promise.all(runs);
    expect(results.every(r => r.code === 0 && r.stdout === 'ok')).toBe(true);
    expect(process.listenerCount('exit')).toBe(beforeExit);
  });

  it('marks termination error tails as truncated even when maxStderrChars is below the tail limit', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'subprocess-small-tail-'));
    const readyFile = path.join(tempDir, 'ready');
    const controller = new AbortController();
    let caught: unknown;
    try {
      const runPromise = runCommand({
        command: '/bin/sh',
        args: [
          '-c',
          'printf "0123456789ABCDEF_END" >&2; touch "$1"; exec sleep 60',
          '_',
          readyFile,
        ],
        cwd: process.cwd(),
        timeoutMs: 10_000,
        maxStderrChars: 10,
        signal: controller.signal,
      });
      void runPromise.catch(() => {});
      await waitForFile(readyFile);
      controller.abort();
      try {
        await runPromise;
      } catch (err) {
        caught = err;
      }
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
    expect(isAbortError(caught)).toBe(true);
    expect((caught as Error).message).toContain('Stderr: ...ABCDEF_END');
  });

  it('rejects immediately without spawning when signal is already aborted and preserves cause', async () => {
    const controller = new AbortController();
    const abortReason = new Error('client disconnected');
    controller.abort(abortReason);
    let caught: unknown;
    try {
      await runCommand({
        command: 'definitely-not-a-real-binary-xyz-12345',
        args: [],
        cwd: process.cwd(),
        timeoutMs: 5000,
        signal: controller.signal,
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(isAbortError(caught)).toBe(true);
    expect((caught as Error).message).toMatch(/was aborted/);
    expect((caught as Error).cause).toBe(abortReason);
  });

  it('terminates the process group when AbortSignal aborts an in-flight command', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'subprocess-abort-'));
    const pidFile = path.join(tempDir, 'grandchild.pid');
    const controller = new AbortController();
    let grandchildPid: number | undefined;
    try {
      const runPromise = runCommand({
        command: '/bin/sh',
        args: [
          '-c',
          'trap "" TERM; sleep 60 & echo $! > "$1.tmp" && mv "$1.tmp" "$1"; wait',
          '_',
          pidFile,
        ],
        cwd: process.cwd(),
        timeoutMs: 10_000,
        killGraceMs: 150,
        signal: controller.signal,
      });
      void runPromise.catch(() => {});
      grandchildPid = await waitForPidFile(pidFile);
      controller.abort();
      await expect(runPromise).rejects.toThrow(/was aborted/);
      await expect(waitForProcessExit(grandchildPid)).resolves.toBe(true);
    } finally {
      if (grandchildPid) {
        try {
          process.kill(grandchildPid, 'SIGKILL');
        } catch {
          // Already terminated.
        }
      }
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe('runInteractiveCommand', () => {
  it('rejects cleanly when spawning a nonexistent binary (ENOENT)', async () => {
    await expect(
      runInteractiveCommand({
        command: 'definitely-not-a-real-binary-xyz-12345',
        args: [],
      })
    ).rejects.toThrow(/ENOENT/);
  });

  it('reports exit code and cleans up its exit listener on settle', async () => {
    const beforeExit = process.listenerCount('exit');
    const runPromise = runInteractiveCommand({
      command: '/bin/sh',
      args: ['-c', 'sleep 0.05; exit 7'],
    });
    expect(process.listenerCount('exit')).toBe(beforeExit + 1);
    await expect(runPromise).resolves.toEqual({ code: 7, signal: null });
    expect(process.listenerCount('exit')).toBe(beforeExit);
  });

  it('reports signal when a child is terminated externally', async () => {
    const result = await runInteractiveCommand({
      command: '/bin/sh',
      args: ['-c', 'kill -TERM $$'],
    });
    expect(result).toEqual({ code: null, signal: 'SIGTERM' });
  });

  it('rejects immediately without spawning when signal is already aborted and preserves cause', async () => {
    const controller = new AbortController();
    const abortReason = new Error('shutdown');
    controller.abort(abortReason);
    let caught: unknown;
    try {
      await runInteractiveCommand({
        command: 'definitely-not-a-real-binary-xyz-12345',
        signal: controller.signal,
      });
    } catch (err) {
      caught = err;
    }
    expect(isAbortError(caught)).toBe(true);
    expect((caught as Error).cause).toBe(abortReason);
  });

  it('settles on SIGTERM before killGraceMs when AbortSignal aborts', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'interactive-sigterm-'));
    const pidFile = path.join(tempDir, 'child.pid');
    const controller = new AbortController();
    let childPid: number | undefined;
    try {
      const runPromise = runInteractiveCommand({
        command: '/bin/sh',
        args: ['-c', 'echo $$ > "$1.tmp" && mv "$1.tmp" "$1"; exec sleep 60', '_', pidFile],
        killGraceMs: 10_000,
        signal: controller.signal,
      });
      void runPromise.catch(() => {});
      childPid = await waitForPidFile(pidFile);
      const startedAt = Date.now();
      controller.abort();
      await expect(runPromise).rejects.toThrow(/was aborted/);
      expect(Date.now() - startedAt).toBeLessThan(5000);
      await expect(waitForProcessExit(childPid)).resolves.toBe(true);
    } finally {
      if (childPid) {
        try {
          process.kill(childPid, 'SIGKILL');
        } catch {
          // Already terminated.
        }
      }
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('escalates to SIGKILL after killGraceMs when the child ignores SIGTERM', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'interactive-sigkill-'));
    const pidFile = path.join(tempDir, 'child.pid');
    const controller = new AbortController();
    let childPid: number | undefined;
    try {
      const runPromise = runInteractiveCommand({
        command: '/bin/sh',
        args: [
          '-c',
          'trap "" TERM; echo $$ > "$1.tmp" && mv "$1.tmp" "$1"; exec sleep 60',
          '_',
          pidFile,
        ],
        killGraceMs: 150,
        signal: controller.signal,
      });
      void runPromise.catch(() => {});
      childPid = await waitForPidFile(pidFile);
      const beforeExit = process.listenerCount('exit');
      controller.abort();
      await expect(runPromise).rejects.toThrow(/was aborted/);
      await expect(waitForProcessExit(childPid)).resolves.toBe(true);
      expect(process.listenerCount('exit')).toBe(beforeExit - 1);
    } finally {
      if (childPid) {
        try {
          process.kill(childPid, 'SIGKILL');
        } catch {
          // Already terminated.
        }
      }
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('treats a shutdown-signal child exit as AbortError when AbortSignal fires after close', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'interactive-sigint-race-'));
    const pidFile = path.join(tempDir, 'child.pid');
    const controller = new AbortController();
    const abortReason = new Error('Received SIGINT');
    try {
      const runPromise = runInteractiveCommand({
        command: '/bin/sh',
        args: ['-c', 'echo $$ > "$1.tmp" && mv "$1.tmp" "$1"; kill -INT $$', '_', pidFile],
        signal: controller.signal,
        abortSettleMs: 10_000,
      });
      void runPromise.catch(() => {});
      const childPid = await waitForPidFile(pidFile);
      await expect(waitForProcessExit(childPid)).resolves.toBe(true);
      await new Promise(resolve => setTimeout(resolve, 25));
      const abortedAt = Date.now();
      controller.abort(abortReason);

      let caught: unknown;
      try {
        await runPromise;
      } catch (err) {
        caught = err;
      }
      expect(isAbortError(caught)).toBe(true);
      expect((caught as Error).cause).toBe(abortReason);
      expect(Date.now() - abortedAt).toBeLessThan(5_000);
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('treats a non-zero child exit as AbortError when AbortSignal fires after close', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'interactive-trapped-sigint-'));
    const pidFile = path.join(tempDir, 'child.pid');
    const controller = new AbortController();
    const abortReason = new Error('Received SIGINT');
    try {
      const runPromise = runInteractiveCommand({
        command: '/bin/sh',
        args: ['-c', 'echo $$ > "$1.tmp" && mv "$1.tmp" "$1"; exit 130', '_', pidFile],
        signal: controller.signal,
        abortSettleMs: 10_000,
      });
      void runPromise.catch(() => {});
      const childPid = await waitForPidFile(pidFile);
      await expect(waitForProcessExit(childPid)).resolves.toBe(true);
      await new Promise(resolve => setTimeout(resolve, 25));
      const abortedAt = Date.now();
      controller.abort(abortReason);

      let caught: unknown;
      try {
        await runPromise;
      } catch (err) {
        caught = err;
      }
      expect(isAbortError(caught)).toBe(true);
      expect((caught as Error).cause).toBe(abortReason);
      expect(Date.now() - abortedAt).toBeLessThan(5_000);
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('does not wait out abortSettleMs when the child exits cleanly with code 0', async () => {
    const controller = new AbortController();
    const startedAt = Date.now();
    const result = await runInteractiveCommand({
      command: '/bin/sh',
      args: ['-c', 'exit 0'],
      signal: controller.signal,
      abortSettleMs: 10_000,
    });
    expect(result).toEqual({ code: 0, signal: null });
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  it('resolves external shutdown signal when AbortSignal is provided but never aborts', async () => {
    const controller = new AbortController();
    const result = await runInteractiveCommand({
      command: '/bin/sh',
      args: ['-c', 'kill -INT $$'],
      signal: controller.signal,
      abortSettleMs: 50,
    });
    expect(result).toEqual({ code: null, signal: 'SIGINT' });
  });
});

describe('buildSubprocessEnv', () => {
  it('keeps the POSIX base allowlist and strips ambient secrets, toolchain keys, and credentialed proxies', () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const sourceEnv: Record<string, string | undefined> = {
        PATH: '/usr/bin',
        HOME: '/home/tester',
        USER: 'tester',
        TMPDIR: '/tmp',
        TERM: 'xterm-256color',
        LANG: 'en_US.UTF-8',
        LC_ALL: 'en_US.UTF-8',
        LC_CTYPE: 'en_US.UTF-8',
        CI: 'true',
        XDG_CONFIG_HOME: '/home/tester/.config',
        SSL_CERT_FILE: '/etc/ssl/cert.pem',
        SSL_CERT_DIR: '/etc/ssl/certs',
        NODE_EXTRA_CA_CERTS: '/etc/ssl/extra.pem',
        HTTP_PROXY: 'http://proxy.internal:8080',
        https_proxy: 'proxy.internal:8443',
        NO_PROXY: '127.0.0.1,localhost',
        // Proxy URLs carrying credentials must be stripped (warning logs key name only)
        HTTPS_PROXY: 'http://alice:secret@proxy.internal:8443',
        ALL_PROXY: 'socks5://token@proxy.internal:1080',
        http_proxy: 'user:pass@proxy.internal:8080',
        // Ambient secrets and non-base toolchain vars must be stripped by default
        AWS_SECRET_ACCESS_KEY: 'secret-aws',
        GITHUB_TOKEN: 'ghp_secret',
        MISE_DATA_DIR: '/home/tester/.local/share/mise',
        MISE_GITHUB_TOKEN: 'ghp_mise_secret',
        FOUNDRY_PROFILE: 'ci',
        FOUNDRY_ETH_RPC_URL: 'https://eth-mainnet.g.alchemy.com/v2/secret-key',
        FOUNDRY_PRIVATE_KEY: '0xdeadbeef',
        SSLKEYLOGFILE: '/tmp/sslkeys.log',
        ETH_PRIVATE_KEY: '0x1234',
        CUSTOM_APP_SECRET: 'top-secret',
        LC_API_KEY: 'secret-lc-key',
        SystemRoot: 'C:\\Windows',
        UNDEFINED_VAR: undefined,
      };

      expect(buildSubprocessEnv({ sourceEnv, platform: 'linux' })).toEqual({
        PATH: '/usr/bin',
        HOME: '/home/tester',
        USER: 'tester',
        TMPDIR: '/tmp',
        TERM: 'xterm-256color',
        LANG: 'en_US.UTF-8',
        LC_ALL: 'en_US.UTF-8',
        LC_CTYPE: 'en_US.UTF-8',
        CI: 'true',
        XDG_CONFIG_HOME: '/home/tester/.config',
        SSL_CERT_FILE: '/etc/ssl/cert.pem',
        SSL_CERT_DIR: '/etc/ssl/certs',
        NODE_EXTRA_CA_CERTS: '/etc/ssl/extra.pem',
        HTTP_PROXY: 'http://proxy.internal:8080',
        https_proxy: 'proxy.internal:8443',
        NO_PROXY: '127.0.0.1,localhost',
      });
      expect(warnSpy).toHaveBeenCalledTimes(3);
      const warnings = warnSpy.mock.calls.map(call => String(call[0])).join('\n');
      expect(warnings).toContain('"HTTPS_PROXY"');
      expect(warnings).toContain('"ALL_PROXY"');
      expect(warnings).toContain('"http_proxy"');
      expect(warnings).not.toContain('alice');
      expect(warnings).not.toContain('secret');
      expect(warnings).not.toContain('token');
      expect(warnings).not.toContain('pass');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('inherits caller-approved allowKeys and merges explicit overrides (removing undefined keys)', () => {
    const sourceEnv: Record<string, string | undefined> = {
      PATH: '/usr/bin',
      TERM: 'xterm',
      MISE_DATA_DIR: '/home/tester/.local/share/mise',
      MISE_GITHUB_TOKEN: 'ghp_mise_secret',
      FOUNDRY_PROFILE: 'ambient-dev',
      GITHUB_TOKEN: 'ghp_secret',
    };

    expect(
      buildSubprocessEnv({
        allowKeys: ['MISE_DATA_DIR'],
        overrides: { RECORD_STATE_DIFF: 'true', TERM: undefined, CUSTOM_VAR: 'value' },
        sourceEnv,
        platform: 'darwin',
      })
    ).toEqual({
      PATH: '/usr/bin',
      MISE_DATA_DIR: '/home/tester/.local/share/mise',
      RECORD_STATE_DIFF: 'true',
      CUSTOM_VAR: 'value',
    });
  });

  it('matches Windows env keys case-insensitively and deduplicates source and override keys', () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const sourceEnv: Record<string, string | undefined> = {
        Path: 'C:\\Windows\\System32',
        PATH: 'C:\\Windows\\System32;C:\\Tools',
        SystemRoot: 'C:\\Windows',
        ComSpec: 'C:\\Windows\\System32\\cmd.exe',
        windir: 'C:\\Windows',
        temp: 'C:\\old-temp',
        Temp: 'C:\\Users\\tester\\AppData\\Local\\Temp',
        LocalAppData: 'C:\\Users\\tester\\AppData\\Local',
        Lc_All: 'en_US.UTF-8',
        Lc_Api_Key: 'secret-lc-key',
        Http_Proxy: 'http://proxy.internal:8080',
        Https_Proxy: 'http://user:pass@proxy.internal:8443',
        Mise_Data_Dir: 'C:\\Users\\tester\\mise',
        Term: 'xterm',
        term: 'dumb',
        AWS_SECRET_ACCESS_KEY: 'secret-aws',
      };

      expect(
        buildSubprocessEnv({
          allowKeys: ['MISE_DATA_DIR'],
          overrides: { PATH: 'C:\\custom;C:\\Windows\\System32', TERM: undefined },
          sourceEnv,
          platform: 'win32',
        })
      ).toEqual({
        PATH: 'C:\\custom;C:\\Windows\\System32',
        SystemRoot: 'C:\\Windows',
        ComSpec: 'C:\\Windows\\System32\\cmd.exe',
        windir: 'C:\\Windows',
        Temp: 'C:\\Users\\tester\\AppData\\Local\\Temp',
        LocalAppData: 'C:\\Users\\tester\\AppData\\Local',
        Lc_All: 'en_US.UTF-8',
        Http_Proxy: 'http://proxy.internal:8080',
        Mise_Data_Dir: 'C:\\Users\\tester\\mise',
      });
      expect(warnSpy).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('strips ambient secrets in runCommand while honoring allowEnvKeys and envOverrides', async () => {
    const prevAws = process.env.AWS_SECRET_ACCESS_KEY;
    const prevMiseData = process.env.MISE_DATA_DIR;
    process.env.AWS_SECRET_ACCESS_KEY = 'super-secret-aws-key';
    process.env.MISE_DATA_DIR = '/tmp/mise-data';
    try {
      const defaultRes = await runCommand({
        command: process.execPath,
        args: ['-e', 'process.stdout.write(JSON.stringify(process.env))'],
        cwd: process.cwd(),
        timeoutMs: 5000,
      });
      expect(defaultRes.code).toBe(0);
      const defaultEnv = JSON.parse(defaultRes.stdout) as Record<string, string>;
      expect(defaultEnv.AWS_SECRET_ACCESS_KEY).toBeUndefined();
      expect(defaultEnv.MISE_DATA_DIR).toBeUndefined();
      expect(defaultEnv.PATH).toBe(process.env.PATH);

      const configuredRes = await runCommand({
        command: process.execPath,
        args: ['-e', 'process.stdout.write(JSON.stringify(process.env))'],
        cwd: process.cwd(),
        timeoutMs: 5000,
        allowEnvKeys: ['MISE_DATA_DIR'],
        envOverrides: { RECORD_STATE_DIFF: 'true' },
      });
      expect(configuredRes.code).toBe(0);
      const configuredEnv = JSON.parse(configuredRes.stdout) as Record<string, string>;
      expect(configuredEnv.AWS_SECRET_ACCESS_KEY).toBeUndefined();
      expect(configuredEnv.MISE_DATA_DIR).toBe('/tmp/mise-data');
      expect(configuredEnv.RECORD_STATE_DIFF).toBe('true');
    } finally {
      if (prevAws === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
      else process.env.AWS_SECRET_ACCESS_KEY = prevAws;
      if (prevMiseData === undefined) delete process.env.MISE_DATA_DIR;
      else process.env.MISE_DATA_DIR = prevMiseData;
    }
  });
});

describe('tailOutput', () => {
  it('returns short strings unchanged and truncates longer strings with an ellipsis prefix', () => {
    expect(tailOutput('')).toBe('');
    const exact = 'a'.repeat(2000);
    expect(tailOutput(exact)).toBe(exact);
    const over = `prefix${'b'.repeat(1995)}TAIL!`;
    expect(tailOutput(over)).toBe(`...${'b'.repeat(1995)}TAIL!`);
  });
});
