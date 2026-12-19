import { describe, expect, it } from '@jest/globals';
import { spawn } from 'child_process';
import { promises as fs } from 'fs';
import { X509Certificate } from 'crypto';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { encodeAbiParameters, encodePacked } from 'viem';
import { createSelfSignedCertificate } from '@/lib/__tests__/cert-helpers';
import { startJsonRpcServer, startTestServer } from '@/lib/__tests__/http-helpers';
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

async function writeStubOttrEnv(tmpRoot: string): Promise<void> {
  const bundlePath = path.join(__dirname, 'fixtures/signatures/valid/creator-signature.json');
  const bundle = JSON.parse(await fs.readFile(bundlePath, 'utf8'));
  const rawBytes = bundle.verificationMaterial.x509CertificateChain.certificates[0].rawBytes;
  const certPem = new X509Certificate(new Uint8Array(Buffer.from(rawBytes, 'base64'))).toString();
  const ottrDir = path.join(tmpRoot, '.ottr');
  await fs.mkdir(ottrDir, { recursive: true });
  await fs.mkdir(path.join(tmpRoot, 'bin'), { recursive: true });
  await fs.writeFile(path.join(ottrDir, 'device-certificate.pem'), certPem);
  await fs.writeFile(path.join(tmpRoot, 'bin', 'ottr-cli'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
}

async function setupDepositFixture(
  tmpRoot: string
): Promise<{ workdir: string; shimPath: string }> {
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
  return { workdir, shimPath };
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
  it('fails fast on invalid RPC URLs, --l2-gas-buffer, --ledger-id, or --creator-email without running forge', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'gen-val-l2-flags-'));
    const workdir = path.join(tmpRoot, 'evm');
    const forgeRanFile = path.join(tmpRoot, 'forge.ran');
    await fs.mkdir(workdir, { recursive: true });
    const shimPath = await writeFakeForgeShim(
      tmpRoot,
      `#!/bin/sh\n: > "${forgeRanFile}"\nexit 0\n`
    );

    const runCli = async (args: string[]) => {
      const cli = spawn(
        'node',
        [
          '--import',
          'tsx',
          GEN_VALIDATION_SCRIPT,
          '--workdir',
          workdir,
          '--forge-cmd',
          'forge script Test',
          ...args,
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
      const [badL1, badL2, badBuffer, badLedger, unsafeLedger, badEmail, malformedEmail] =
        await Promise.all([
          runCli(['--rpc-url', 'not-a-url-secret']),
          runCli([
            '--rpc-url',
            'http://127.0.0.1:8545',
            '--estimate-l2-gas',
            '--l2-rpc-url',
            'ws://127.0.0.1:8545',
          ]),
          runCli([
            '--rpc-url',
            'http://127.0.0.1:8545',
            '--estimate-l2-gas',
            '--l2-rpc-url',
            'http://127.0.0.1:8545',
            '--l2-gas-buffer',
            '20abc',
          ]),
          runCli(['--rpc-url', 'http://127.0.0.1:8545', '--ledger-id', '0abc']),
          runCli(['--rpc-url', 'http://127.0.0.1:8545', '--ledger-id', '99999999999999999999']),
          runCli(['--rpc-url', 'http://127.0.0.1:8545', '--creator-email', 'not-an-email-secret']),
          runCli(['--rpc-url', 'http://127.0.0.1:8545', '--creator-email', 'a@b..c']),
        ]);

      expect(badL1.exit.code).toBe(1);
      expect(badL1.stderr).toContain('Invalid RPC URL');
      expect(badL1.stderr).not.toContain('secret');

      expect(badL2.exit.code).toBe(1);
      expect(badL2.stderr).toContain('Invalid L2 RPC URL protocol');

      expect(badBuffer.exit.code).toBe(1);
      expect(badBuffer.stderr).toContain('--l2-gas-buffer must be an integer between 0 and 100');

      expect(badLedger.exit.code).toBe(1);
      expect(badLedger.stderr).toContain('--ledger-id must be a non-negative integer');

      expect(unsafeLedger.exit.code).toBe(1);
      expect(unsafeLedger.stderr).toContain('--ledger-id must be a non-negative integer');

      expect(badEmail.exit.code).toBe(1);
      expect(badEmail.stderr).toContain('Invalid --creator-email value');
      expect(badEmail.stderr).not.toContain('secret');

      expect(malformedEmail.exit.code).toBe(1);
      expect(malformedEmail.stderr).toContain('Invalid --creator-email value');

      await expect(fs.access(forgeRanFile)).rejects.toThrow();
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('writes l2GasEstimation and updated L2_GAS_LIMIT to --out on the happy path', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'gen-val-l2-ok-'));
    const outFile = path.join(tmpRoot, 'out.json');
    const { workdir, shimPath } = await setupDepositFixture(tmpRoot);
    await writeStubOttrEnv(tmpRoot);

    const l1Rpc = await startJsonRpcServer((parsed, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: '0x1' }));
    });
    const l2Rpc = await startJsonRpcServer((parsed, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: '0x186a0' })); // 100_000
    });

    try {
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
          '--l2-gas-buffer',
          '25',
          '--out',
          outFile,
        ],
        {
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, PATH: shimPath, HOME: tmpRoot },
        }
      );
      const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        resolve => cli.once('close', (code, signal) => resolve({ code, signal }))
      );

      expect(exit).toEqual({ code: 0, signal: null });
      const written = JSON.parse(await fs.readFile(outFile, 'utf8'));
      expect(written.l2GasEstimation).toEqual({
        estimatedGas: '100000',
        buffer: 25,
        recommendedGasLimit: '125000',
      });
      expect(written.cmd).toContain('L2_GAS_LIMIT=125000');
    } finally {
      await l1Rpc.close();
      await l2Rpc.close();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('aborts an in-flight L2 gas RPC on SIGINT and exits 130 without writing output', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'gen-val-l2-sigint-'));
    const outFile = path.join(tmpRoot, 'out.json');
    const { workdir, shimPath } = await setupDepositFixture(tmpRoot);

    const l1Rpc = await startJsonRpcServer((parsed, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: '0x1' }));
    });
    let markL2Hit!: () => void;
    const l2Hit = new Promise<void>(resolve => {
      markL2Hit = resolve;
    });
    const l2Rpc = await startTestServer(() => {
      markL2Hit();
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

  it('logs L2 RPC failure once without leaking URL secrets and continues writing output', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'gen-val-l2-redact-'));
    const outFile = path.join(tmpRoot, 'out.json');
    const { workdir, shimPath } = await setupDepositFixture(tmpRoot);
    await writeStubOttrEnv(tmpRoot);

    const l1Rpc = await startJsonRpcServer((parsed, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: '0x1' }));
    });
    const l2Rpc = await startTestServer((req, res) => {
      res.writeHead(401, { 'Content-Type': 'text/plain' });
      res.end(`Forbidden ${req.url} ${req.headers.authorization ?? ''}`);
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
        '--out',
        outFile,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PATH: shimPath, HOME: tmpRoot } }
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

      expect(exit).toEqual({ code: 0, signal: null });
      expect(stderr.match(/❌ L2 gas estimation failed:/g) ?? []).toHaveLength(1);
      expect(stdout).toContain('Continuing without L2 gas estimation');
      const written = JSON.parse(await fs.readFile(outFile, 'utf8'));
      expect(written.l2GasEstimation).toBeUndefined();
      const combined = `${stdout}\n${stderr}`;
      for (const secret of [
        'super-secret-key',
        'secret-basic-pass',
        'hidden-query-secret',
        Buffer.from('rpcuser:secret-basic-pass').toString('base64'),
      ]) {
        expect(combined).not.toContain(secret);
      }
    } finally {
      cli.kill('SIGKILL');
      await l1Rpc.close();
      await l2Rpc.close();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('skips L2 gas estimation when forge stdout is head-truncated even if a valid event remains in the tail', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'gen-val-l2-truncated-'));
    const outFile = path.join(tmpRoot, 'out.json');
    const workdir = path.join(tmpRoot, 'evm');
    await fs.mkdir(workdir, { recursive: true });
    await writeStubOttrEnv(tmpRoot);

    const opaqueData = encodePacked(
      ['uint256', 'uint256', 'uint64', 'bool', 'bytes'],
      [BigInt(0), BigInt(0), BigInt(100_000), false, '0x1234']
    );
    const traceLine = `    ├─ emit TransactionDeposited(from: 0x1111111111111111111111111111111111111111, to: 0x2222222222222222222222222222222222222222, version: 0, opaqueData: ${opaqueData})`;
    const stateDiffFixturePath = path.join(tmpRoot, 'fixture-stateDiff.json');
    await fs.writeFile(stateDiffFixturePath, buildMinimalStateDiffJson());
    const emitTruncatedScript = path.join(tmpRoot, 'emit-truncated.cjs');
    await fs.writeFile(
      emitTruncatedScript,
      [
        "const fs = require('fs');",
        `fs.copyFileSync(${JSON.stringify(stateDiffFixturePath)}, 'stateDiff.json');`,
        // Exceed DEFAULT_MAX_STDOUT_CHARS (16 MiB) before emitting a valid deposit event so
        // BoundedBuffer drops the head while keeping the tail event intact.
        "const chunk = 'x'.repeat(1024 * 1024);",
        'for (let i = 0; i < 17; i += 1) process.stdout.write(chunk);',
        `process.stdout.write(${JSON.stringify(`\n${traceLine}\n`)});`,
      ].join('\n')
    );
    const shimPath = await writeFakeForgeShim(
      tmpRoot,
      `#!/bin/sh\nexec "${process.execPath}" "${emitTruncatedScript}"\n`
    );

    const l1Rpc = await startJsonRpcServer((parsed, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: '0x1' }));
    });
    let l2Requests = 0;
    const l2Rpc = await startJsonRpcServer((parsed, res) => {
      l2Requests += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: '0x186a0' }));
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
      { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PATH: shimPath, HOME: tmpRoot } }
    );
    let stderr = '';
    cli.stderr.setEncoding('utf8');
    cli.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });

    try {
      const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        resolve => cli.once('close', (code, signal) => resolve({ code, signal }))
      );

      expect(exit).toEqual({ code: 0, signal: null });
      expect(l2Requests).toBe(0);
      expect(stderr).toContain('Forge output was truncated');
      const written = JSON.parse(await fs.readFile(outFile, 'utf8'));
      expect(written.l2GasEstimation).toBeUndefined();
      expect(written.cmd).not.toContain('L2_GAS_LIMIT=');
    } finally {
      cli.kill('SIGKILL');
      await l1Rpc.close();
      await l2Rpc.close();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('genValidationFile ottr-cli invocation', () => {
  async function withOttrFixture<T>(
    prefix: string,
    fn: (ctx: {
      tmpRoot: string;
      outFile: string;
      spawnCli: (options?: { extraArgs?: string[]; detached?: boolean }) => {
        child: ReturnType<typeof spawn>;
        done: Promise<{
          exit: { code: number | null; signal: NodeJS.Signals | null };
          stdout: string;
          stderr: string;
        }>;
      };
    }) => Promise<T>
  ): Promise<T> {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    const outFile = path.join(tmpRoot, 'out.json');
    const { workdir, shimPath } = await setupDepositFixture(tmpRoot);
    const l1Rpc = await startJsonRpcServer((parsed, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: '0x1' }));
    });

    const spawnCli = (options: { extraArgs?: string[]; detached?: boolean } = {}) => {
      const child = spawn(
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
          '--out',
          outFile,
          ...(options.extraArgs ?? []),
        ],
        {
          detached: options.detached ?? false,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, PATH: shimPath, HOME: tmpRoot },
        }
      );
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
      });
      const done = new Promise<{
        exit: { code: number | null; signal: NodeJS.Signals | null };
        stdout: string;
        stderr: string;
      }>(resolve => {
        child.once('close', (code, signal) => resolve({ exit: { code, signal }, stdout, stderr }));
      });
      return { child, done };
    };

    try {
      return await fn({ tmpRoot, outFile, spawnCli });
    } finally {
      await l1Rpc.close();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  }

  it('uses trimmed --creator-email with exact casing and skips ottr-cli', async () => {
    await withOttrFixture('gen-val-creator-email-', async ({ tmpRoot, outFile, spawnCli }) => {
      const ottrRanFile = path.join(tmpRoot, 'ottr.ran');
      await fs.writeFile(
        path.join(tmpRoot, 'bin', 'ottr-cli'),
        `#!/bin/sh\n: > "${ottrRanFile}"\nexit 1\n`,
        { mode: 0o755 }
      );

      const { exit } = await spawnCli({
        extraArgs: ['--creator-email', '  Alice@Coinbase.com  '],
      }).done;

      expect(exit).toEqual({ code: 0, signal: null });
      await expect(fs.access(ottrRanFile)).rejects.toThrow();
      const written = JSON.parse(await fs.readFile(outFile, 'utf8'));
      expect(written.taskOriginConfig.taskCreator.commonName).toBe('Alice@Coinbase.com');
    });
  });

  it('reuses an unexpired local user:/// device certificate without calling ottr-cli', async () => {
    await withOttrFixture('gen-val-local-cert-', async ({ tmpRoot, outFile, spawnCli }) => {
      const ottrRanFile = path.join(tmpRoot, 'ottr.ran');
      const ottrDir = path.join(tmpRoot, '.ottr');
      await fs.mkdir(ottrDir, { recursive: true });
      await fs.writeFile(
        path.join(ottrDir, 'device-certificate.pem'),
        createSelfSignedCertificate({ sanUri: 'user:///local.creator@coinbase.com' }).certPem
      );
      await fs.writeFile(
        path.join(tmpRoot, 'bin', 'ottr-cli'),
        `#!/bin/sh\n: > "${ottrRanFile}"\nexit 1\n`,
        { mode: 0o755 }
      );

      const { exit } = await spawnCli().done;

      expect(exit).toEqual({ code: 0, signal: null });
      await expect(fs.access(ottrRanFile)).rejects.toThrow();
      const written = JSON.parse(await fs.readFile(outFile, 'utf8'));
      expect(written.taskOriginConfig.taskCreator.commonName).toBe('local.creator@coinbase.com');
    });
  });

  it('falls back to ottr-cli when local cert is a facilitator cert', async () => {
    await withOttrFixture('gen-val-fallback-ottr-', async ({ tmpRoot, outFile, spawnCli }) => {
      const ottrDir = path.join(tmpRoot, '.ottr');
      const expectedCertPath = path.join(ottrDir, 'device-certificate.pem');
      await fs.mkdir(ottrDir, { recursive: true });
      await fs.writeFile(
        expectedCertPath,
        createSelfSignedCertificate({ sanUri: 'ldap:///base-facilitators' }).certPem
      );
      const mintedCertFixture = path.join(tmpRoot, 'minted-cert.pem');
      await fs.writeFile(
        mintedCertFixture,
        createSelfSignedCertificate({ sanUri: 'user:///fresh.creator@coinbase.com' }).certPem
      );
      const ottrStubScript = path.join(tmpRoot, 'ottr-stub.cjs');
      await fs.writeFile(
        ottrStubScript,
        [
          "const fs = require('fs');",
          `const certIdx = process.argv.indexOf('--certificate-path');`,
          `fs.copyFileSync(${JSON.stringify(mintedCertFixture)}, process.argv[certIdx + 1]);`,
        ].join('\n')
      );
      await fs.writeFile(
        path.join(tmpRoot, 'bin', 'ottr-cli'),
        `#!/bin/sh\nexec "${process.execPath}" "${ottrStubScript}" "$@"\n`,
        { mode: 0o755 }
      );

      const { exit } = await spawnCli().done;

      expect(exit).toEqual({ code: 0, signal: null });
      const written = JSON.parse(await fs.readFile(outFile, 'utf8'));
      expect(written.taskOriginConfig.taskCreator.commonName).toBe('fresh.creator@coinbase.com');
    });
  });

  it('invokes ottr-cli with explicit ~/.ottr paths and writes taskCreator commonName', async () => {
    await withOttrFixture('gen-val-ottr-args-', async ({ tmpRoot, outFile, spawnCli }) => {
      const argsCaptureFile = path.join(tmpRoot, 'ottr-args.json');
      const ottrDir = path.join(tmpRoot, '.ottr');
      const expectedCertPath = path.join(ottrDir, 'device-certificate.pem');
      const expectedKeyPath = path.join(ottrDir, 'device-certificate-key.pem');
      const mintedCertFixture = path.join(tmpRoot, 'minted-cert.pem');
      await fs.writeFile(
        mintedCertFixture,
        createSelfSignedCertificate({ sanUri: 'user:///fresh.creator@coinbase.com' }).certPem
      );
      const ottrStubScript = path.join(tmpRoot, 'ottr-stub.cjs');
      await fs.writeFile(
        ottrStubScript,
        [
          "const fs = require('fs');",
          `fs.writeFileSync(${JSON.stringify(argsCaptureFile)}, JSON.stringify(process.argv.slice(2)));`,
          `const certIdx = process.argv.indexOf('--certificate-path');`,
          `fs.copyFileSync(${JSON.stringify(mintedCertFixture)}, process.argv[certIdx + 1]);`,
        ].join('\n')
      );
      await fs.writeFile(
        path.join(tmpRoot, 'bin', 'ottr-cli'),
        `#!/bin/sh\nexec "${process.execPath}" "${ottrStubScript}" "$@"\n`,
        { mode: 0o755 }
      );

      const { exit } = await spawnCli().done;

      expect(exit).toEqual({ code: 0, signal: null });
      const capturedArgs = JSON.parse(await fs.readFile(argsCaptureFile, 'utf8'));
      expect(capturedArgs).toEqual([
        'generate',
        'device-certificate',
        '--environment',
        'production',
        '--region',
        'us-east-1',
        '--extended-key-usage=CodeSigningCertificate',
        '--certificate-path',
        expectedCertPath,
        '--private-key-path',
        expectedKeyPath,
      ]);
      const written = JSON.parse(await fs.readFile(outFile, 'utf8'));
      expect(written.taskOriginConfig.taskCreator.commonName).toBe('fresh.creator@coinbase.com');
    });
  });

  it('fails when ottr-cli leaves or mints an ldap:/// facilitator cert instead of a user:/// cert', async () => {
    await withOttrFixture('gen-val-wrong-scheme-', async ({ tmpRoot, outFile, spawnCli }) => {
      const ottrDir = path.join(tmpRoot, '.ottr');
      const certPath = path.join(ottrDir, 'device-certificate.pem');
      await fs.mkdir(ottrDir, { recursive: true });
      await fs.writeFile(
        certPath,
        createSelfSignedCertificate({ sanUri: 'ldap:///base-facilitators' }).certPem
      );
      await fs.writeFile(path.join(tmpRoot, 'bin', 'ottr-cli'), '#!/bin/sh\nexit 0\n', {
        mode: 0o755,
      });

      const { exit, stderr } = await spawnCli().done;

      expect(exit).toEqual({ code: 1, signal: null });
      expect(stderr).toContain('does not use the expected "user:///" scheme');
      await expect(fs.access(outFile)).rejects.toThrow();
    });
  });

  it('aborts an in-flight ottr-cli run on SIGTERM and exits 143 without writing output', async () => {
    await withOttrFixture('gen-val-ottr-sigterm-', async ({ tmpRoot, outFile, spawnCli }) => {
      const pidFile = path.join(tmpRoot, 'ottr.pid');
      await fs.writeFile(
        path.join(tmpRoot, 'bin', 'ottr-cli'),
        `#!/bin/sh\necho $$ > "${pidFile}.tmp" && mv "${pidFile}.tmp" "${pidFile}"\nexec sleep 60\n`,
        { mode: 0o755 }
      );

      const { child, done } = spawnCli();
      let ottrPid: number | undefined;
      try {
        ottrPid = await waitForPidFile(pidFile, 15_000);
        child.kill('SIGTERM');
        const { exit, stderr } = await done;

        expect(exit).toEqual({ code: 128 + os.constants.signals.SIGTERM, signal: null });
        expect(stderr).toContain('Aborted by SIGTERM');
        await expect(waitForProcessExit(ottrPid, 5_000)).resolves.toBe(true);
        await expect(fs.access(outFile)).rejects.toThrow();
      } finally {
        if (ottrPid) {
          try {
            process.kill(ottrPid, 'SIGKILL');
          } catch {
            // Already terminated.
          }
        }
        child.kill('SIGKILL');
      }
    });
  });

  it('aborts cleanly on foreground process-group SIGINT and exits 130 without writing output', async () => {
    await withOttrFixture('gen-val-ottr-sigint-', async ({ tmpRoot, outFile, spawnCli }) => {
      const pidFile = path.join(tmpRoot, 'ottr.pid');
      await fs.writeFile(
        path.join(tmpRoot, 'bin', 'ottr-cli'),
        `#!/bin/sh\necho $$ > "${pidFile}.tmp" && mv "${pidFile}.tmp" "${pidFile}"\nexec sleep 60\n`,
        { mode: 0o755 }
      );

      const { child, done } = spawnCli({ detached: true });
      let ottrPid: number | undefined;
      try {
        ottrPid = await waitForPidFile(pidFile, 15_000);
        process.kill(-child.pid!, 'SIGINT');
        const { exit, stderr } = await done;

        expect(exit).toEqual({ code: 128 + os.constants.signals.SIGINT, signal: null });
        expect(stderr).toContain('Aborted by SIGINT');
        expect(stderr).not.toContain('Device certificate generation terminated by signal');
        await expect(waitForProcessExit(ottrPid, 5_000)).resolves.toBe(true);
        await expect(fs.access(outFile)).rejects.toThrow();
      } finally {
        if (ottrPid) {
          try {
            process.kill(ottrPid, 'SIGKILL');
          } catch {
            // Already terminated.
          }
        }
        if (child.pid) {
          try {
            process.kill(-child.pid, 'SIGKILL');
          } catch {
            // Already terminated.
          }
        }
      }
    });
  });
});
