import { describe, expect, it, jest } from '@jest/globals';
import { promises as fs } from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { encodeAbiParameters } from 'viem';
import { SimulationInProgressError, StateDiffClient } from '../state-diff';
import { isAbortError } from '../abort';
import type { RunCommandResult } from '../subprocess';
import { waitForFile } from './process-helpers';
import { startJsonRpcServer } from './http-helpers';

describe('StateDiffClient.simulate locking, containment, and cleanup', () => {
  const spyRunCommand = (client: StateDiffClient) =>
    jest.spyOn(client as unknown as { runCommand: () => Promise<RunCommandResult> }, 'runCommand');

  const mockResult = (overrides: Partial<RunCommandResult> = {}): RunCommandResult => ({
    stdout: '',
    stderr: '',
    stdoutTruncated: false,
    stderrTruncated: false,
    code: 1,
    signal: null,
    ...overrides,
  });

  it('rejects symlinks whose resolved target escapes allowedDir', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'state-diff-symlink-'));
    const allowedDir = path.join(tmpRoot, 'allowed');
    const outsideDir = path.join(tmpRoot, 'outside');
    const escapeLink = path.join(allowedDir, 'escape');
    await fs.mkdir(allowedDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.symlink(outsideDir, escapeLink);

    const client = new StateDiffClient(0, allowedDir);
    try {
      await expect(
        client.simulate('http://127.0.0.1:8545', ['forge', 'script', 'A'], escapeLink)
      ).rejects.toThrow(/Path traversal detected/);
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('rejects overlapping simulations on the same resolved workdir and symlink without leaking paths', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'state-diff-lock-'));
    const evmDir = path.join(tmpRoot, 'evm');
    const otherDir = path.join(tmpRoot, 'other-evm');
    const symlinkDir = path.join(tmpRoot, 'evm-link');
    await fs.mkdir(evmDir, { recursive: true });
    await fs.mkdir(otherDir, { recursive: true });
    await fs.symlink(evmDir, symlinkDir);

    let markEntered!: () => void;
    const firstEntered = new Promise<void>(resolve => {
      markEntered = resolve;
    });
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>(resolve => {
      releaseFirst = resolve;
    });

    const clientA = new StateDiffClient(0, tmpRoot);
    const clientB = new StateDiffClient(0, tmpRoot);
    const spyA = spyRunCommand(clientA).mockImplementation(async () => {
      markEntered();
      await firstBlocked;
      return mockResult({ stderr: 'boom' });
    });
    const spyB = spyRunCommand(clientB).mockResolvedValue(mockResult({ stderr: 'boom' }));

    try {
      const firstRun = clientA.simulate('http://127.0.0.1:8545', ['forge', 'script', 'A'], evmDir);
      await firstEntered;

      let caught: unknown;
      try {
        await clientB.simulate('http://127.0.0.1:8545', ['forge', 'script', 'B'], evmDir);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(SimulationInProgressError);
      expect((caught as Error).message).not.toContain(tmpRoot);
      const crossRealmError = Object.assign(new Error('in progress'), {
        [Symbol.for('task-signing-tool.SimulationInProgressError')]: true,
      });
      expect(crossRealmError).toBeInstanceOf(SimulationInProgressError);

      await expect(
        clientB.simulate('http://127.0.0.1:8545', ['forge', 'script', 'B'], symlinkDir)
      ).rejects.toBeInstanceOf(SimulationInProgressError);

      // Distinct workdir is not blocked.
      await expect(
        clientB.simulate('http://127.0.0.1:8545', ['forge', 'script', 'C'], otherDir)
      ).rejects.toThrow(/exit code 1/);

      releaseFirst();
      await expect(firstRun).rejects.toThrow(/exit code 1/);

      // Lock is released, so a subsequent run enters cleanly.
      await expect(
        clientB.simulate('http://127.0.0.1:8545', ['forge', 'script', 'B'], evmDir)
      ).rejects.toThrow(/exit code 1/);
      expect(spyA).toHaveBeenCalledTimes(1);
      expect(spyB).toHaveBeenCalledTimes(2);
    } finally {
      spyA.mockRestore();
      spyB.mockRestore();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('reports signal termination clearly when forge is killed by a signal', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'state-diff-signal-'));
    const evmDir = path.join(tmpRoot, 'evm');
    await fs.mkdir(evmDir, { recursive: true });
    const client = new StateDiffClient(0, tmpRoot);
    const spy = spyRunCommand(client).mockResolvedValue(
      mockResult({ stderr: 'interrupted', code: null, signal: 'SIGTERM' })
    );

    try {
      await expect(
        client.simulate('http://127.0.0.1:8545', ['forge', 'script', 'A'], evmDir)
      ).rejects.toThrow(/terminated by signal SIGTERM/);
    } finally {
      spy.mockRestore();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('truncates oversized stdout and stderr on non-zero forge exit', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'state-diff-truncate-'));
    const evmDir = path.join(tmpRoot, 'evm');
    await fs.mkdir(evmDir, { recursive: true });
    const client = new StateDiffClient(0, tmpRoot);
    const spy = spyRunCommand(client).mockResolvedValue(
      mockResult({
        stdout: `${'a'.repeat(3000)}STDOUT_TAIL`,
        stderr: `${'b'.repeat(3000)}STDERR_TAIL`,
      })
    );

    try {
      let caught: unknown;
      try {
        await client.simulate('http://127.0.0.1:8545', ['forge', 'script', 'A'], evmDir);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      const message = (caught as Error).message;
      expect(message).toContain('Stdout: ...');
      expect(message).toContain('STDOUT_TAIL');
      expect(message).toContain('Stderr: ...');
      expect(message).toContain('STDERR_TAIL');
      expect(message.length).toBeLessThan(4500);
    } finally {
      spy.mockRestore();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('warns when forge stdout was truncated past the buffer limit', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'state-diff-stdout-trunc-'));
    const evmDir = path.join(tmpRoot, 'evm');
    await fs.mkdir(evmDir, { recursive: true });
    const client = new StateDiffClient(0, tmpRoot);
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const controller = new AbortController();
    const spy = spyRunCommand(client).mockImplementation(async () => {
      controller.abort();
      return mockResult({ stdout: 'tail', stdoutTruncated: true, code: 0 });
    });

    try {
      await expect(
        client.simulate('http://127.0.0.1:8545', ['forge', 'script', 'A'], evmDir, {
          signal: controller.signal,
        })
      ).rejects.toThrow(/was aborted/);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('forge stdout exceeded buffer'));
    } finally {
      spy.mockRestore();
      warnSpy.mockRestore();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('clears stale stateDiff.json before spawn, removes it on failure, and preserves primary errors', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'state-diff-cleanup-'));
    const evmDir = path.join(tmpRoot, 'evm');
    await fs.mkdir(evmDir, { recursive: true });
    const stateDiffFile = path.join(evmDir, 'stateDiff.json');
    const client = new StateDiffClient(0, tmpRoot);
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const spy = spyRunCommand(client).mockImplementation(async () => {
      await expect(fs.access(stateDiffFile)).rejects.toThrow();
      await fs.writeFile(stateDiffFile, '{"stale":true}');
      return mockResult({ stderr: 'boom' });
    });

    try {
      await fs.writeFile(stateDiffFile, '{"old":true}');
      await expect(
        client.simulate('http://127.0.0.1:8545', ['forge', 'script', 'A'], evmDir)
      ).rejects.toThrow(/exit code 1/);
      await expect(fs.access(stateDiffFile)).rejects.toThrow();

      // If cleanup fails after a primary error, the original simulation error is not masked.
      spy.mockImplementationOnce(async () => {
        await fs.mkdir(stateDiffFile); // Causes unlink in catch to fail with EISDIR/EPERM.
        return mockResult({ stderr: 'primary-boom' });
      });
      await expect(
        client.simulate('http://127.0.0.1:8545', ['forge', 'script', 'A'], evmDir)
      ).rejects.toThrow(/primary-boom/);
      expect(warnSpy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
      warnSpy.mockRestore();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('aborts an in-flight simulation via AbortSignal, cleans up stateDiff.json, and releases the lock', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'state-diff-abort-'));
    const evmDir = path.join(tmpRoot, 'evm');
    await fs.mkdir(evmDir, { recursive: true });
    const stateDiffFile = path.join(evmDir, 'stateDiff.json');
    const binDir = path.join(tmpRoot, 'bin');
    const fakeForgePath = path.join(binDir, 'forge');
    const readyFile = path.join(tmpRoot, 'ready');
    const originalPath = process.env.PATH ?? '';
    await fs.mkdir(binDir, { recursive: true });
    await fs.writeFile(
      fakeForgePath,
      '#!/bin/sh\nprintf "{}" > stateDiff.json\n: > "$3.tmp"\nmv "$3.tmp" "$3"\nsleep 60\n',
      { mode: 0o755 }
    );
    const controller = new AbortController();
    const client = new StateDiffClient(0, tmpRoot);

    try {
      process.env.PATH = `${binDir}${path.delimiter}${originalPath}`;
      const runPromise = client.simulate(
        'http://127.0.0.1:8545',
        ['forge', 'script', 'Test', readyFile],
        evmDir,
        { signal: controller.signal }
      );
      void runPromise.catch(() => {});

      await waitForFile(readyFile);
      await expect(fs.access(stateDiffFile)).resolves.toBeUndefined();

      controller.abort();
      await expect(runPromise).rejects.toThrow(/was aborted/);
      await expect(fs.access(stateDiffFile)).rejects.toThrow();

      // Lock is released immediately after abort, so a follow-up simulation can enter.
      const spy = spyRunCommand(client).mockResolvedValueOnce(
        mockResult({ stderr: 'after-abort' })
      );
      try {
        await expect(
          client.simulate('http://127.0.0.1:8545', ['forge', 'script', 'B'], evmDir)
        ).rejects.toThrow(/after-abort/);
      } finally {
        spy.mockRestore();
      }
    } finally {
      process.env.PATH = originalPath;
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('aborts an in-flight eth_chainId RPC via AbortSignal, cleans up stateDiff.json, and releases the lock', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'state-diff-rpc-abort-'));
    const evmDir = path.join(tmpRoot, 'evm');
    await fs.mkdir(evmDir, { recursive: true });
    const stateDiffFile = path.join(evmDir, 'stateDiff.json');
    const controller = new AbortController();
    const client = new StateDiffClient(0, tmpRoot);

    let markRpcHit!: () => void;
    const rpcHit = new Promise<void>(resolve => {
      markRpcHit = resolve;
    });
    const server = http.createServer(() => {
      markRpcHit();
      // Intentionally keep the connection open until aborted.
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Failed to bind local test HTTP server');
    }
    const rpcUrl = `http://127.0.0.1:${address.port}`;

    const spy = spyRunCommand(client).mockImplementation(async () => {
      await fs.writeFile(stateDiffFile, '{}');
      return mockResult({ code: 0 });
    });

    try {
      const startedAt = Date.now();
      const runPromise = client.simulate(rpcUrl, ['forge', 'script', 'A'], evmDir, {
        signal: controller.signal,
      });
      void runPromise.catch(() => {});

      await rpcHit;
      const responseAborted = new Error('Response aborted');
      responseAborted.name = 'ResponseAborted';
      controller.abort(responseAborted);
      const abortErr = await runPromise.catch(err => err);
      expect(isAbortError(abortErr)).toBe(true);
      expect(abortErr).toBeInstanceOf(Error);
      expect((abortErr as Error).message).toMatch(/was aborted/);
      expect(Date.now() - startedAt).toBeLessThan(5000);
      await expect(fs.access(stateDiffFile)).rejects.toThrow();

      // Lock is released immediately after RPC abort, so a follow-up simulation can enter.
      spy.mockResolvedValueOnce(mockResult({ stderr: 'after-rpc-abort' }));
      await expect(client.simulate(rpcUrl, ['forge', 'script', 'B'], evmDir)).rejects.toThrow(
        /after-rpc-abort/
      );
    } finally {
      spy.mockRestore();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('times out a hung eth_chainId RPC consistently even without a caller AbortSignal', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'state-diff-rpc-timeout-'));
    const evmDir = path.join(tmpRoot, 'evm');
    await fs.mkdir(evmDir, { recursive: true });
    const stateDiffFile = path.join(evmDir, 'stateDiff.json');
    const client = new StateDiffClient(0, tmpRoot);

    let markRpcHit!: () => void;
    const rpcHit = new Promise<void>(resolve => {
      markRpcHit = resolve;
    });
    const server = http.createServer(() => {
      markRpcHit();
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Failed to bind local test HTTP server');
    }
    const rpcUrl = `http://127.0.0.1:${address.port}`;

    const timeoutController = new AbortController();
    const timeoutSpy = jest
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValueOnce(timeoutController.signal);
    const spy = spyRunCommand(client).mockImplementation(async () => {
      await fs.writeFile(stateDiffFile, '{}');
      return mockResult({ code: 0 });
    });

    try {
      const runPromise = client.simulate(rpcUrl, ['forge', 'script', 'A'], evmDir);
      void runPromise.catch(() => {});
      await rpcHit;
      timeoutController.abort(
        new DOMException('The operation was aborted due to timeout', 'TimeoutError')
      );
      await expect(runPromise).rejects.toThrow(/eth_chainId RPC timed out after 10000ms/);
      await expect(fs.access(stateDiffFile)).rejects.toThrow();
    } finally {
      timeoutSpy.mockRestore();
      spy.mockRestore();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('rejects non-HTTP rpcUrl before running forge and without leaking URL secrets', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'state-diff-bad-rpc-'));
    const evmDir = path.join(tmpRoot, 'evm');
    await fs.mkdir(evmDir, { recursive: true });
    const client = new StateDiffClient(0, tmpRoot);
    const spy = spyRunCommand(client);

    try {
      const err = await client
        .simulate('ws://127.0.0.1:8545/v2/secret-token', ['forge', 'script', 'A'], evmDir)
        .catch(e => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe('Invalid RPC URL protocol: must be http: or https:');
      expect((err as Error).message).not.toContain('secret-token');
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it.each(['', '0x0', null])(
    'rejects malformed or non-positive eth_chainId response (%p) and cleans up stateDiff.json',
    async badChainId => {
      const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'state-diff-bad-chainid-'));
      const evmDir = path.join(tmpRoot, 'evm');
      await fs.mkdir(evmDir, { recursive: true });
      const stateDiffFile = path.join(evmDir, 'stateDiff.json');
      const client = new StateDiffClient(0, tmpRoot);
      const server = await startJsonRpcServer((parsed, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: badChainId }));
      });
      const spy = spyRunCommand(client).mockImplementation(async () => {
        await fs.writeFile(stateDiffFile, '{}');
        return mockResult({ code: 0 });
      });

      try {
        await expect(client.simulate(server.url, ['forge', 'script', 'A'], evmDir)).rejects.toThrow(
          /^Invalid eth_chainId response: expected positive hex quantity$/
        );
        await expect(fs.access(stateDiffFile)).rejects.toThrow();
      } finally {
        spy.mockRestore();
        await server.close();
        await fs.rm(tmpRoot, { recursive: true, force: true });
      }
    }
  );

  it('does not attempt duplicate cleanup when pre-spawn stateDiff.json removal fails', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'state-diff-prespawn-fail-'));
    const evmDir = path.join(tmpRoot, 'evm');
    await fs.mkdir(path.join(evmDir, 'stateDiff.json'), { recursive: true });
    const client = new StateDiffClient(0, tmpRoot);
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const spy = spyRunCommand(client);

    try {
      await expect(
        client.simulate('http://127.0.0.1:8545', ['forge', 'script', 'A'], evmDir)
      ).rejects.toThrow(/Failed to delete stateDiff\.json/);
      expect(spy).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();

      // Lock was still released despite the pre-spawn cleanup failure.
      await fs.rmdir(path.join(evmDir, 'stateDiff.json'));
      spy.mockResolvedValueOnce(mockResult({ stderr: 'after-prespawn-fail' }));
      await expect(
        client.simulate('http://127.0.0.1:8545', ['forge', 'script', 'B'], evmDir)
      ).rejects.toThrow(/after-prespawn-fail/);
    } finally {
      spy.mockRestore();
      warnSpy.mockRestore();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('rejects disallowed forge commands before spawning or acquiring the simulation lock', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'state-diff-cmd-validate-'));
    const evmDir = path.join(tmpRoot, 'evm');
    await fs.mkdir(evmDir, { recursive: true });
    const client = new StateDiffClient(0, tmpRoot);
    const spy = spyRunCommand(client);

    try {
      await expect(
        client.simulate('http://127.0.0.1:8545', ['bash', '-c', 'id'], evmDir)
      ).rejects.toThrow(/Disallowed command/);
      await expect(
        client.simulate(
          'http://127.0.0.1:8545',
          ['forge', 'script', 'A', '--mnemonics', 'x'],
          evmDir
        )
      ).rejects.toThrow(/not allowed/);
      await expect(
        client.simulate('http://127.0.0.1:8545', ['PATH=/tmp', 'forge', 'script', 'A'], evmDir)
      ).rejects.toThrow(/Environment variable "PATH" is not allowed/);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('preserves quoted command formatting in result.cmd via formatForgeCommand', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'state-diff-cmd-format-'));
    const evmDir = path.join(tmpRoot, 'evm');
    await fs.mkdir(evmDir, { recursive: true });
    const stateDiffFile = path.join(evmDir, 'stateDiff.json');
    const client = new StateDiffClient(0, tmpRoot);
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x1' }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Failed to bind local test HTTP server');
    }
    const rpcUrl = `http://127.0.0.1:${address.port}`;
    const emptyArray = encodeAbiParameters([{ type: 'bytes[]' }], [[]]);
    const emptyOverrides = encodeAbiParameters(
      [
        {
          type: 'tuple',
          components: [
            { name: 'from', type: 'address' },
            { name: 'to', type: 'address' },
            { name: 'data', type: 'bytes' },
            {
              name: 'stateOverrides',
              type: 'tuple[]',
              components: [
                { name: 'contractAddress', type: 'address' },
                {
                  name: 'overrides',
                  type: 'tuple[]',
                  components: [
                    { name: 'key', type: 'bytes32' },
                    { name: 'value', type: 'bytes32' },
                  ],
                },
              ],
            },
          ],
        },
      ],
      [
        {
          from: '0x0000000000000000000000000000000000000001',
          to: '0x0000000000000000000000000000000000000002',
          data: '0x',
          stateOverrides: [],
        },
      ]
    );
    const stateDiffPayload = JSON.stringify({
      targetSafe: '0x0000000000000000000000000000000000000001',
      dataToSign: `0x1901${'a'.repeat(64)}${'b'.repeat(64)}`,
      stateDiff: emptyArray,
      preimages: emptyArray,
      overrides: emptyOverrides,
    });
    const spy = spyRunCommand(client).mockImplementation(async () => {
      await fs.writeFile(stateDiffFile, stateDiffPayload);
      return mockResult({ code: 0 });
    });

    try {
      const { result, forgeOutputTruncated } = await client.simulate(
        rpcUrl,
        ['NOTE=hello world', 'forge', 'script', 'Test', '--sig', 'run(uint256, address)'],
        evmDir
      );
      expect(result.cmd).toBe("NOTE='hello world' forge script Test --sig 'run(uint256, address)'");
      expect(forgeOutputTruncated).toBe(false);

      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        spy.mockImplementationOnce(async () => {
          await fs.writeFile(stateDiffFile, stateDiffPayload);
          return mockResult({ code: 0, stdoutTruncated: true });
        });
        const truncatedSim = await client.simulate(rpcUrl, ['forge', 'script', 'Test'], evmDir);
        expect(truncatedSim.forgeOutputTruncated).toBe(true);
      } finally {
        warnSpy.mockRestore();
      }
    } finally {
      spy.mockRestore();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('rejects script targets that escape allowedDir lexically or via symlink, while allowing standby paths within allowedDir', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'state-diff-script-contain-'));
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'state-diff-script-outside-'));
    const evmDir = path.join(tmpRoot, 'active', 'evm');
    const standbyScriptDir = path.join(tmpRoot, 'standby', 'evm', 'tasks', 'demo', 'script');
    await fs.mkdir(evmDir, { recursive: true });
    await fs.mkdir(standbyScriptDir, { recursive: true });
    await fs.writeFile(path.join(standbyScriptDir, 'Demo.s.sol'), '// ok\n');

    const outsideScript = path.join(outsideDir, 'Evil.s.sol');
    await fs.writeFile(outsideScript, '// evil\n');
    const symlinkScript = path.join(evmDir, 'EvilLink.s.sol');
    await fs.symlink(outsideScript, symlinkScript);
    const extensionlessSymlink = path.join(evmDir, 'EvilLink');
    await fs.symlink(outsideScript, extensionlessSymlink);
    const outsideSubDir = path.join(outsideDir, 'sub');
    await fs.mkdir(outsideSubDir, { recursive: true });
    const symlinkSubDir = path.join(evmDir, 'link');
    await fs.symlink(outsideSubDir, symlinkSubDir);

    const client = new StateDiffClient(0, tmpRoot);
    const spy = spyRunCommand(client).mockResolvedValue(mockResult({ stderr: 'reached-spawn' }));

    try {
      await expect(
        client.simulate(
          'http://127.0.0.1:8545',
          ['forge', 'script', '../../../outside/Evil.s.sol:Evil'],
          evmDir
        )
      ).rejects.toThrow(/Path traversal detected/);

      await expect(
        client.simulate('http://127.0.0.1:8545', ['forge', 'script', 'EvilLink.s.sol:Evil'], evmDir)
      ).rejects.toThrow(/Path traversal detected/);

      await expect(
        client.simulate('http://127.0.0.1:8545', ['forge', 'script', 'EvilLink'], evmDir)
      ).rejects.toThrow(/Path traversal detected/);

      await expect(
        client.simulate('http://127.0.0.1:8545', ['forge', 'script', 'EvilLink:Evil'], evmDir)
      ).rejects.toThrow(/Path traversal detected/);

      await expect(
        client.simulate(
          'http://127.0.0.1:8545',
          ['forge', 'script', 'link/../Evil.s.sol:Evil'],
          evmDir
        )
      ).rejects.toThrow(/Path traversal detected/);

      expect(spy).not.toHaveBeenCalled();

      await expect(
        client.simulate(
          'http://127.0.0.1:8545',
          ['forge', 'script', '../../standby/evm/tasks/demo/script/Demo.s.sol:Demo'],
          evmDir
        )
      ).rejects.toThrow(/reached-spawn/);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
      await fs.rm(tmpRoot, { recursive: true, force: true });
      await fs.rm(outsideDir, { recursive: true, force: true });
    }
  });

  it('rejects malformed or schema-invalid stateDiff.json and cleans up the file', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'state-diff-schema-'));
    const evmDir = path.join(tmpRoot, 'evm');
    await fs.mkdir(evmDir, { recursive: true });
    const stateDiffFile = path.join(evmDir, 'stateDiff.json');
    const client = new StateDiffClient(0, tmpRoot);
    const server = await startJsonRpcServer((parsed, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: '0x1' }));
    });
    const spy = spyRunCommand(client);

    try {
      spy.mockImplementationOnce(async () => {
        await fs.writeFile(stateDiffFile, '{not-json');
        return mockResult({ code: 0 });
      });
      await expect(client.simulate(server.url, ['forge', 'script', 'A'], evmDir)).rejects.toThrow(
        /Invalid JSON in stateDiff\.json/
      );
      await expect(fs.access(stateDiffFile)).rejects.toThrow();

      spy.mockImplementationOnce(async () => {
        await fs.writeFile(
          stateDiffFile,
          JSON.stringify({
            targetSafe: 'not-an-address',
            dataToSign: '0x1901',
            stateDiff: 'not-hex',
            preimages: '0x',
            overrides: '0x',
          })
        );
        return mockResult({ code: 0 });
      });
      await expect(client.simulate(server.url, ['forge', 'script', 'A'], evmDir)).rejects.toThrow(
        /Invalid stateDiff\.json.*targetSafe.*stateDiff/
      );
      await expect(fs.access(stateDiffFile)).rejects.toThrow();
    } finally {
      spy.mockRestore();
      await server.close();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('spawns forge with a sanitized env, forge/mise allowlist, parsedCmd.env, and forced RECORD_STATE_DIFF', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'state-diff-env-'));
    const evmDir = path.join(tmpRoot, 'evm');
    const binDir = path.join(tmpRoot, 'bin');
    const captureFile = path.join(tmpRoot, 'captured-env.json');
    const captureScript = path.join(tmpRoot, 'capture-env.cjs');
    const fakeForgePath = path.join(binDir, 'forge');
    await fs.mkdir(evmDir, { recursive: true });
    await fs.mkdir(binDir, { recursive: true });
    await fs.writeFile(
      captureScript,
      [
        "const fs = require('fs');",
        `fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify(process.env));`,
        "process.stderr.write('stop-after-capture');",
        'process.exit(1);',
      ].join('\n')
    );
    await fs.writeFile(
      fakeForgePath,
      `#!/bin/sh\nexec "${process.execPath}" "${captureScript}" "$@"\n`,
      { mode: 0o755 }
    );

    const client = new StateDiffClient(0, tmpRoot);
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const savedEnv = {
      PATH: process.env.PATH,
      CI: process.env.CI,
      AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY,
      MISE_GITHUB_TOKEN: process.env.MISE_GITHUB_TOKEN,
      MISE_DATA_DIR: process.env.MISE_DATA_DIR,
      FOUNDRY_ETH_RPC_URL: process.env.FOUNDRY_ETH_RPC_URL,
      FOUNDRY_PROFILE: process.env.FOUNDRY_PROFILE,
      FOUNDRY_VIA_IR: process.env.FOUNDRY_VIA_IR,
      SSLKEYLOGFILE: process.env.SSLKEYLOGFILE,
      HTTPS_PROXY: process.env.HTTPS_PROXY,
    };
    process.env.PATH = `${binDir}${path.delimiter}${savedEnv.PATH ?? ''}`;
    process.env.CI = 'true';
    process.env.AWS_SECRET_ACCESS_KEY = 'secret-aws';
    process.env.MISE_GITHUB_TOKEN = 'ghp_mise_secret';
    process.env.MISE_DATA_DIR = '/tmp/mise-data';
    process.env.FOUNDRY_ETH_RPC_URL = 'https://rpc.example/secret';
    process.env.FOUNDRY_PROFILE = 'ambient-profile';
    process.env.FOUNDRY_VIA_IR = 'true';
    process.env.SSLKEYLOGFILE = '/tmp/sslkeys.log';
    process.env.HTTPS_PROXY = 'http://user:pass@proxy.internal:8443';

    try {
      await expect(
        client.simulate(
          'http://127.0.0.1:8545',
          ['TASK_VAR=42', 'FOUNDRY_PROFILE=ci', 'RECORD_STATE_DIFF=false', 'forge', 'script', 'A'],
          evmDir
        )
      ).rejects.toThrow(/stop-after-capture/);

      const capturedEnv = JSON.parse(await fs.readFile(captureFile, 'utf8')) as Record<
        string,
        string | undefined
      >;
      expect(capturedEnv.AWS_SECRET_ACCESS_KEY).toBeUndefined();
      expect(capturedEnv.MISE_GITHUB_TOKEN).toBeUndefined();
      expect(capturedEnv.FOUNDRY_ETH_RPC_URL).toBeUndefined();
      expect(capturedEnv.FOUNDRY_VIA_IR).toBeUndefined();
      expect(capturedEnv.SSLKEYLOGFILE).toBeUndefined();
      expect(capturedEnv.HTTPS_PROXY).toBeUndefined();
      expect(capturedEnv.CI).toBe('true');
      expect(capturedEnv.MISE_DATA_DIR).toBe('/tmp/mise-data');
      expect(capturedEnv.FOUNDRY_PROFILE).toBe('ci');
      expect(capturedEnv.TASK_VAR).toBe('42');
      expect(capturedEnv.RECORD_STATE_DIFF).toBe('true');
    } finally {
      warnSpy.mockRestore();
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
