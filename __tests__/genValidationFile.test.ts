import { describe, expect, it } from '@jest/globals';
import { spawn } from 'child_process';
import { promises as fs } from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { encodeAbiParameters, encodePacked } from 'viem';
import { waitForFile, waitForPidFile, waitForProcessExit } from '@/lib/__tests__/process-helpers';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GEN_VALIDATION_SCRIPT = path.resolve(__dirname, '../scripts/genValidationFile.ts');

async function writeFakeForgeShim(tmpRoot: string, body: string): Promise<string> {
  const binDir = path.join(tmpRoot, 'bin');
  const forgePath = path.join(binDir, 'forge');
  await fs.mkdir(binDir, { recursive: true });
  await fs.writeFile(forgePath, body, { mode: 0o755 });
  return `${binDir}${path.delimiter}${process.env.PATH ?? ''}`;
}

function buildMinimalStateDiffJson(): string {
  const zeroAddr = '0x0000000000000000000000000000000000000000' as const;
  const overrides = encodeAbiParameters(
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
    [{ from: zeroAddr, to: zeroAddr, data: '0x', stateOverrides: [] }]
  );
  const emptyArray = encodeAbiParameters([{ type: 'bytes32[]' }], [[]]);
  return JSON.stringify({
    targetSafe: '0x1111111111111111111111111111111111111111',
    dataToSign: '0x1901' + '11'.repeat(32) + '22'.repeat(32),
    stateDiff: emptyArray,
    preimages: emptyArray,
    overrides,
  });
}

async function startLocalServer(
  handler: http.RequestListener
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind local test HTTP server');
  }
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

describe('genValidationFile CLI signal handling', () => {
  it('gracefully aborts forge on SIGINT, cleans up stateDiff.json, and exits 130', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'gen-val-sigint-'));
    const workdir = path.join(tmpRoot, 'evm');
    const pidFile = path.join(tmpRoot, 'grandchild.pid');
    const stateDiffFile = path.join(workdir, 'stateDiff.json');
    await fs.mkdir(workdir, { recursive: true });

    let grandchildPid: number | undefined;
    const shimPath = await writeFakeForgeShim(
      tmpRoot,
      '#!/bin/sh\nprintf "{}" > stateDiff.json\nsleep 60 &\necho $! > "$PID_FILE.tmp" && mv "$PID_FILE.tmp" "$PID_FILE"\nwait\n'
    );
    const forgeCmd = 'forge script Test';
    const cli = spawn(
      'node',
      [
        '--import',
        'tsx',
        GEN_VALIDATION_SCRIPT,
        '--rpc-url',
        'http://127.0.0.1:8545',
        '--workdir',
        workdir,
        '--forge-cmd',
        forgeCmd,
      ],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, PATH: shimPath, PID_FILE: pidFile },
      }
    );

    let stderr = '';
    cli.stderr.setEncoding('utf8');
    cli.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });

    try {
      grandchildPid = await waitForPidFile(pidFile);
      cli.kill('SIGINT');

      const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        resolve => cli.once('close', (code, signal) => resolve({ code, signal }))
      );

      expect(exit).toEqual({ code: 128 + os.constants.signals.SIGINT, signal: null });
      expect(stderr).toContain('Aborted by SIGINT');
      await expect(fs.access(stateDiffFile)).rejects.toThrow();
      await expect(waitForProcessExit(grandchildPid)).resolves.toBe(true);
    } finally {
      cli.kill('SIGKILL');
      if (grandchildPid) {
        try {
          process.kill(grandchildPid, 'SIGKILL');
        } catch {
          // Already terminated.
        }
      }
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('force-exits on repeat SIGINT and SIGKILLs the detached forge process group via exit listener', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'gen-val-repeat-sigint-'));
    const workdir = path.join(tmpRoot, 'evm');
    const pidFile = path.join(tmpRoot, 'grandchild.pid');
    const termFile = path.join(tmpRoot, 'term.seen');
    await fs.mkdir(workdir, { recursive: true });
    // Record receipt of SIGTERM from the first SIGINT while keeping both child and grandchild alive
    // inside the 5s killGraceMs window so the second SIGINT fires deterministically.
    const scriptFile = path.join(tmpRoot, 'hang.cjs');
    await fs.writeFile(
      scriptFile,
      [
        "const fs = require('fs');",
        "const { spawn } = require('child_process');",
        "process.on('SIGTERM', () => {",
        "  fs.writeFileSync(process.env.TERM_FILE + '.tmp', '1');",
        "  fs.renameSync(process.env.TERM_FILE + '.tmp', process.env.TERM_FILE);",
        '});',
        `const child = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 60000)']);`,
        "fs.writeFileSync(process.env.PID_FILE + '.tmp', String(child.pid));",
        "fs.renameSync(process.env.PID_FILE + '.tmp', process.env.PID_FILE);",
        'setInterval(() => {}, 60000);',
      ].join('\n')
    );
    const shimPath = await writeFakeForgeShim(
      tmpRoot,
      `#!/bin/sh\nexec "${process.execPath}" "${scriptFile}"\n`
    );

    let grandchildPid: number | undefined;
    const cli = spawn(
      'node',
      [
        '--import',
        'tsx',
        GEN_VALIDATION_SCRIPT,
        '--rpc-url',
        'http://127.0.0.1:8545',
        '--workdir',
        workdir,
        '--forge-cmd',
        'forge script Test',
      ],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, PATH: shimPath, PID_FILE: pidFile, TERM_FILE: termFile },
      }
    );

    try {
      grandchildPid = await waitForPidFile(pidFile);
      cli.kill('SIGINT');
      await waitForFile(termFile);

      const secondSignalAt = Date.now();
      cli.kill('SIGINT');

      const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        resolve => cli.once('close', (code, signal) => resolve({ code, signal }))
      );

      expect(exit).toEqual({ code: 128 + os.constants.signals.SIGINT, signal: null });
      // Exited immediately via process.exit instead of waiting for the 5s SIGKILL grace timeout.
      expect(Date.now() - secondSignalAt).toBeLessThan(4000);
      await expect(waitForProcessExit(grandchildPid)).resolves.toBe(true);
    } finally {
      cli.kill('SIGKILL');
      if (grandchildPid) {
        try {
          process.kill(grandchildPid, 'SIGKILL');
        } catch {
          // Already terminated.
        }
      }
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('rejects disallowed --forge-cmd arguments with a non-zero exit code', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'gen-val-disallowed-'));
    const workdir = path.join(tmpRoot, 'evm');
    await fs.mkdir(workdir, { recursive: true });

    try {
      const cli = spawn(
        'node',
        [
          '--import',
          'tsx',
          GEN_VALIDATION_SCRIPT,
          '--rpc-url',
          'http://127.0.0.1:8545',
          '--workdir',
          workdir,
          '--forge-cmd',
          'forge script Test --ffi',
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );

      let stderr = '';
      cli.stderr.setEncoding('utf8');
      cli.stderr.on('data', (chunk: string) => {
        stderr += chunk;
      });

      const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        resolve => cli.once('close', (code, signal) => resolve({ code, signal }))
      );

      expect(exit.code).toBe(1);
      expect(stderr).toContain('Flag "--ffi" is not allowed');
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('preserves quoted and empty arguments and spaced env values across the forge subprocess', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'gen-val-argv-env-'));
    const workdir = path.join(tmpRoot, 'evm');
    const captureFile = path.join(tmpRoot, 'captured.json');
    const captureScript = path.join(tmpRoot, 'capture.cjs');
    await fs.mkdir(workdir, { recursive: true });
    await fs.writeFile(
      captureScript,
      [
        "const fs = require('fs');",
        'fs.writeFileSync(',
        '  process.env.CAPTURE_FILE,',
        '  JSON.stringify({',
        '    argv: process.argv.slice(2),',
        '    note: process.env.NOTE,',
        '    empty: process.env.EMPTY,',
        '    recordStateDiff: process.env.RECORD_STATE_DIFF,',
        '  })',
        ');',
        'process.exit(1);',
      ].join('\n')
    );
    const shimPath = await writeFakeForgeShim(
      tmpRoot,
      `#!/bin/sh\nexec "${process.execPath}" "${captureScript}" "$@"\n`
    );

    try {
      const cli = spawn(
        'node',
        [
          '--import',
          'tsx',
          GEN_VALIDATION_SCRIPT,
          '--rpc-url',
          'http://127.0.0.1:8545',
          '--workdir',
          workdir,
          '--forge-cmd',
          "NOTE='hello world' EMPTY='' forge script Test --sig 'run(uint256, address)' '' -- -100",
        ],
        {
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, PATH: shimPath, CAPTURE_FILE: captureFile },
        }
      );

      const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        resolve => cli.once('close', (code, signal) => resolve({ code, signal }))
      );

      expect(exit.code).toBe(1);
      const captured = JSON.parse(await fs.readFile(captureFile, 'utf8'));
      expect(captured).toEqual({
        argv: ['script', 'Test', '--sig', 'run(uint256, address)', '', '--', '-100'],
        note: 'hello world',
        empty: '',
        recordStateDiff: 'true',
      });
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('genValidationFile L2 gas estimation CLI', () => {
  it('fails fast on invalid --l2-rpc-url or --l2-gas-buffer without running forge', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'gen-val-l2-flags-'));
    const workdir = path.join(tmpRoot, 'evm');
    const forgeRanFile = path.join(tmpRoot, 'forge.ran');
    await fs.mkdir(workdir, { recursive: true });
    const shimPath = await writeFakeForgeShim(
      tmpRoot,
      `#!/bin/sh\n: > "${forgeRanFile}"\nexit 0\n`
    );

    const runCli = async (extraArgs: string[]) => {
      const cli = spawn(
        'node',
        [
          '--import',
          'tsx',
          GEN_VALIDATION_SCRIPT,
          '--rpc-url',
          'http://127.0.0.1:8545',
          '--workdir',
          workdir,
          '--forge-cmd',
          'forge script Test',
          '--estimate-l2-gas',
          ...extraArgs,
        ],
        { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PATH: shimPath } }
      );
      let stderr = '';
      cli.stderr.setEncoding('utf8');
      cli.stderr.on('data', (chunk: string) => {
        stderr += chunk;
      });
      const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        resolve => cli.once('close', (code, signal) => resolve({ code, signal }))
      );
      return { exit, stderr };
    };

    try {
      const badProtocol = await runCli(['--l2-rpc-url', 'ws://127.0.0.1:8545']);
      expect(badProtocol.exit.code).toBe(1);
      expect(badProtocol.stderr).toContain('Invalid L2 RPC URL protocol');

      const badUrl = await runCli(['--l2-rpc-url', 'not-a-url-secret-token']);
      expect(badUrl.exit.code).toBe(1);
      expect(badUrl.stderr).toContain('Invalid L2 RPC URL');
      expect(badUrl.stderr).not.toContain('secret-token');

      const badBuffer = await runCli([
        '--l2-rpc-url',
        'http://127.0.0.1:8545',
        '--l2-gas-buffer',
        '20abc',
      ]);
      expect(badBuffer.exit.code).toBe(1);
      expect(badBuffer.stderr).toContain('--l2-gas-buffer must be an integer between 0 and 100');

      await expect(fs.access(forgeRanFile)).rejects.toThrow();
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('aborts an in-flight L2 gas RPC on SIGINT and exits 130 without writing output', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'gen-val-l2-sigint-'));
    const workdir = path.join(tmpRoot, 'evm');
    const outFile = path.join(tmpRoot, 'out.json');
    await fs.mkdir(workdir, { recursive: true });

    const opaqueData = encodePacked(
      ['uint256', 'uint256', 'uint64', 'bool', 'bytes'],
      [BigInt(0), BigInt(0), BigInt(100_000), false, '0x1234']
    );
    const traceLine = `    ├─ emit TransactionDeposited(from: 0x1111111111111111111111111111111111111111, to: 0x2222222222222222222222222222222222222222, version: 0, opaqueData: ${opaqueData})`;
    const stateDiffFixturePath = path.join(tmpRoot, 'fixture-stateDiff.json');
    await fs.writeFile(stateDiffFixturePath, buildMinimalStateDiffJson());
    const shimPath = await writeFakeForgeShim(
      tmpRoot,
      `#!/bin/sh\ncp "${stateDiffFixturePath}" stateDiff.json\nprintf '%s\\n' '${traceLine}'\n`
    );

    const l1Rpc = await startLocalServer((req, res) => {
      let body = '';
      req.on('data', c => {
        body += c;
      });
      req.on('end', () => {
        const parsed = JSON.parse(body) as { id: number };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: '0x1' }));
      });
    });

    let markL2Hit!: () => void;
    const l2Hit = new Promise<void>(resolve => {
      markL2Hit = resolve;
    });
    const l2Rpc = await startLocalServer(() => {
      markL2Hit();
      // Intentionally hang until SIGINT aborts the CLI.
    });

    const cli = spawn(
      'node',
      [
        '--import',
        'tsx',
        GEN_VALIDATION_SCRIPT,
        '--rpc-url',
        l1Rpc.url,
        '--workdir',
        workdir,
        '--forge-cmd',
        'forge script Test',
        '--estimate-l2-gas',
        '--l2-rpc-url',
        l2Rpc.url,
        '--out',
        outFile,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PATH: shimPath } }
    );

    let stderr = '';
    cli.stderr.setEncoding('utf8');
    cli.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      resolve => cli.once('close', (code, signal) => resolve({ code, signal }))
    );

    try {
      const outcome = await Promise.race([
        l2Hit.then(() => 'hit' as const),
        exitPromise.then(() => 'exited' as const),
      ]);
      if (outcome !== 'hit') {
        throw new Error(`CLI exited before reaching L2 RPC. stderr:\n${stderr}`);
      }
      cli.kill('SIGINT');

      const exit = await exitPromise;

      expect(exit).toEqual({ code: 128 + os.constants.signals.SIGINT, signal: null });
      expect(stderr).toContain('Aborted by SIGINT');
      await expect(fs.access(outFile)).rejects.toThrow();
    } finally {
      cli.kill('SIGKILL');
      await l1Rpc.close();
      await l2Rpc.close();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('logs L2 RPC failure once without leaking URL secrets to stdout or stderr', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'gen-val-l2-redact-'));
    const workdir = path.join(tmpRoot, 'evm');
    await fs.mkdir(workdir, { recursive: true });

    const opaqueData = encodePacked(
      ['uint256', 'uint256', 'uint64', 'bool', 'bytes'],
      [BigInt(0), BigInt(0), BigInt(100_000), false, '0x1234']
    );
    const traceLine = `    ├─ emit TransactionDeposited(from: 0x1111111111111111111111111111111111111111, to: 0x2222222222222222222222222222222222222222, version: 0, opaqueData: ${opaqueData})`;
    const stateDiffFixturePath = path.join(tmpRoot, 'fixture-stateDiff.json');
    await fs.writeFile(stateDiffFixturePath, buildMinimalStateDiffJson());
    const shimPath = await writeFakeForgeShim(
      tmpRoot,
      `#!/bin/sh\ncp "${stateDiffFixturePath}" stateDiff.json\nprintf '%s\\n' '${traceLine}'\n`
    );
    // Stub ottr-cli so the test never invokes production certificate tooling on dev machines.
    await fs.writeFile(path.join(tmpRoot, 'bin', 'ottr-cli'), '#!/bin/sh\nexit 1\n', {
      mode: 0o755,
    });

    const l1Rpc = await startLocalServer((req, res) => {
      let body = '';
      req.on('data', c => {
        body += c;
      });
      req.on('end', () => {
        const parsed = JSON.parse(body) as { id: number };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: '0x1' }));
      });
    });

    const l2Rpc = await startLocalServer((req, res) => {
      let body = '';
      req.on('data', c => {
        body += c;
      });
      req.on('end', () => {
        const parsed = JSON.parse(body) as { id: number };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: parsed.id,
            error: { code: -32000, message: 'execution reverted' },
          })
        );
      });
    });

    const secretL2Url =
      l2Rpc.url.replace('http://', 'http://rpcuser:secret-basic-pass@') +
      '/v2/super-secret-key?token=hidden-query-secret';

    const cli = spawn(
      'node',
      [
        '--import',
        'tsx',
        GEN_VALIDATION_SCRIPT,
        '--rpc-url',
        l1Rpc.url,
        '--workdir',
        workdir,
        '--forge-cmd',
        'forge script Test',
        '--estimate-l2-gas',
        '--l2-rpc-url',
        secretL2Url,
      ],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        // Point HOME to an empty dir so device-cert lookup never touches real user credentials.
        env: { ...process.env, PATH: shimPath, HOME: tmpRoot },
      }
    );

    let stdout = '';
    let stderr = '';
    cli.stdout.setEncoding('utf8');
    cli.stderr.setEncoding('utf8');
    cli.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    cli.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });

    try {
      const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        resolve => cli.once('close', (code, signal) => resolve({ code, signal }))
      );

      expect(exit.code).toBe(1);
      const failureLogs = stderr.match(/❌ L2 gas estimation failed:/g) ?? [];
      expect(failureLogs).toHaveLength(1);
      expect(stdout).toContain('Continuing without L2 gas estimation');
      const combined = `${stdout}\n${stderr}`;
      for (const secret of ['super-secret-key', 'secret-basic-pass', 'hidden-query-secret']) {
        expect(combined).not.toContain(secret);
      }
    } finally {
      cli.kill('SIGKILL');
      await l1Rpc.close();
      await l2Rpc.close();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
