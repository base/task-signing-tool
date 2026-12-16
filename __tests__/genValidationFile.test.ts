import { describe, expect, it } from '@jest/globals';
import { spawn } from 'child_process';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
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
      `#!/bin/sh\nprintf "{}" > stateDiff.json\nsleep 60 &\necho $! > "${pidFile}.tmp" && mv "${pidFile}.tmp" "${pidFile}"\nwait\n`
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
        env: { ...process.env, PATH: shimPath },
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
        `const pidFile = ${JSON.stringify(pidFile)};`,
        `const termFile = ${JSON.stringify(termFile)};`,
        "process.on('SIGTERM', () => {",
        "  fs.writeFileSync(termFile + '.tmp', '1');",
        "  fs.renameSync(termFile + '.tmp', termFile);",
        '});',
        `const child = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 60000)']);`,
        "fs.writeFileSync(pidFile + '.tmp', String(child.pid));",
        "fs.renameSync(pidFile + '.tmp', pidFile);",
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
        env: { ...process.env, PATH: shimPath },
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
        `const captureFile = ${JSON.stringify(captureFile)};`,
        'fs.writeFileSync(',
        '  captureFile,',
        '  JSON.stringify({',
        '    argv: process.argv.slice(2),',
        '    note: process.env.NOTE,',
        '    empty: process.env.EMPTY,',
        '    recordStateDiff: process.env.RECORD_STATE_DIFF,',
        '    awsSecret: process.env.AWS_SECRET_ACCESS_KEY ?? null,',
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
          env: { ...process.env, PATH: shimPath, AWS_SECRET_ACCESS_KEY: 'should-not-leak' },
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
        awsSecret: null,
      });
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
