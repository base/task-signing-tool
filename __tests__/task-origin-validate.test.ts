import path from 'path';
import { fileURLToPath } from 'url';
import os from 'os';
import fs from 'fs/promises';
import crypto from 'crypto';
import * as tar from 'tar';
import { execFileSync } from 'child_process';
import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import {
  buildDeterministicTarballBuffer,
  createDeterministicTarball,
  buildAndValidateSignature,
  verifyTarballSignature,
} from '../src/lib/task-origin-validate';
import type { TaskOriginVerifyOptions } from '../src/lib/task-origin-validate';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.resolve(__dirname, 'fixtures');
// The tarball is scoped to a single network config dir; cache/ and out/ build
// artifacts live at the task root, outside this leaf, so they are never signed.
const VALID_TASK_FOLDER = path.join(FIXTURES_DIR, 'valid-task', 'config', 'chain1');
const MODIFIED_TASK_FOLDER = path.join(FIXTURES_DIR, 'modified-task', 'config', 'chain1');
const VALID_SIGNATURES_DIR = path.join(FIXTURES_DIR, 'signatures/valid');
const PINNING_SIGNATURES_DIR = path.join(FIXTURES_DIR, 'signatures/pinning');

const TASK_CREATOR_EMAIL = 'alexis.williams.1@coinbase.com';
const WRONG_TASK_CREATOR_EMAIL = 'test@test.com';

function validate(overrides: Partial<TaskOriginVerifyOptions> = {}) {
  return buildAndValidateSignature({
    taskFolderPath: VALID_TASK_FOLDER,
    signatureFile: path.join(VALID_SIGNATURES_DIR, 'creator-signature.json'),
    commonName: TASK_CREATOR_EMAIL,
    role: 'taskCreator',
    ...overrides,
  });
}

async function computeFileHash(filePath: string): Promise<string> {
  const content = await fs.readFile(filePath);
  return crypto.createHash('sha256').update(new Uint8Array(content)).digest('hex');
}

async function listTarEntries(tarballPath: string): Promise<string[]> {
  const entries: string[] = [];
  await tar.list({
    file: tarballPath,
    onReadEntry: entry => {
      entries.push(entry.path);
    },
  });
  return entries;
}

async function listTaskOriginTempDirs(): Promise<string[]> {
  const entries = await fs.readdir(os.tmpdir());
  return entries.filter(name => name.startsWith('task-origin-')).sort();
}

async function listCwdTarFiles(): Promise<string[]> {
  const entries = await fs.readdir(process.cwd());
  return entries.filter(name => name.endsWith('.tar')).sort();
}

describe('createDeterministicTarball', () => {
  let tempDir: string;
  let createdTarballs: string[] = [];

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tarball-test-'));
    createdTarballs = [];
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });

    for (const tarball of createdTarballs) {
      const parent = path.dirname(tarball);
      if (path.basename(parent).startsWith('task-origin-')) {
        await fs.rm(parent, { recursive: true, force: true });
      } else {
        await fs.rm(tarball, { force: true });
      }
    }

    jest.restoreAllMocks();
  });

  it('produces a valid tarball', async () => {
    await fs.writeFile(path.join(tempDir, 'test.txt'), 'test content');

    const tarballPath = await createDeterministicTarball(tempDir);
    createdTarballs.push(tarballPath);

    const stats = await fs.stat(tarballPath);
    expect(stats.size).toBeGreaterThan(0);

    const entries = await listTarEntries(tarballPath);
    expect(entries).toContain('test.txt');
  });

  it('produces deterministic output with identical hash', async () => {
    await fs.writeFile(path.join(tempDir, 'file1.txt'), 'content 1');
    await fs.writeFile(path.join(tempDir, 'file2.txt'), 'content 2');
    await fs.mkdir(path.join(tempDir, 'subdir'), { recursive: true });
    await fs.writeFile(path.join(tempDir, 'subdir', 'file3.txt'), 'content 3');

    const tarball1 = await createDeterministicTarball(tempDir);
    createdTarballs.push(tarball1);
    const hash1 = await computeFileHash(tarball1);

    const tarball2 = await createDeterministicTarball(tempDir);
    createdTarballs.push(tarball2);
    const hash2 = await computeFileHash(tarball2);

    expect(hash1).toBe(hash2);
  });

  it('sorts files alphabetically in the tarball', async () => {
    await fs.mkdir(path.join(tempDir, 'zebra'), { recursive: true });
    await fs.mkdir(path.join(tempDir, 'apple'), { recursive: true });
    await fs.writeFile(path.join(tempDir, 'zebra', 'file.txt'), 'zebra data');
    await fs.writeFile(path.join(tempDir, 'apple', 'file.txt'), 'apple data');
    await fs.writeFile(path.join(tempDir, 'middle.txt'), 'middle data');
    await fs.writeFile(path.join(tempDir, 'aaa.txt'), 'aaa data');
    await fs.writeFile(path.join(tempDir, 'zzz.txt'), 'zzz data');

    const tarballPath = await createDeterministicTarball(tempDir);
    createdTarballs.push(tarballPath);

    const entries = await listTarEntries(tarballPath);

    const sortedEntries = [...entries].sort();
    expect(entries).toEqual(sortedEntries);
  });

  it('includes nested directories', async () => {
    await fs.mkdir(path.join(tempDir, 'level1', 'level2', 'level3'), { recursive: true });
    await fs.writeFile(path.join(tempDir, 'level1', 'l1.txt'), 'level 1');
    await fs.writeFile(path.join(tempDir, 'level1', 'level2', 'l2.txt'), 'level 2');
    await fs.writeFile(path.join(tempDir, 'level1', 'level2', 'level3', 'l3.txt'), 'level 3');

    const tarballPath = await createDeterministicTarball(tempDir);
    createdTarballs.push(tarballPath);

    const entries = await listTarEntries(tarballPath);

    expect(entries).toContain('level1/l1.txt');
    expect(entries).toContain('level1/level2/l2.txt');
    expect(entries).toContain('level1/level2/level3/l3.txt');
  });

  it('writes the tarball into a unique temp directory under os.tmpdir() and never into cwd', async () => {
    const cwdTarsBefore = await listCwdTarFiles();
    await fs.writeFile(path.join(tempDir, 'test.txt'), 'test content');

    const tarballPath = await createDeterministicTarball(tempDir);
    createdTarballs.push(tarballPath);

    const realTmpDir = await fs.realpath(os.tmpdir());
    const realTarballDir = await fs.realpath(path.dirname(tarballPath));
    expect(realTarballDir.startsWith(realTmpDir + path.sep)).toBe(true);
    expect(path.basename(realTarballDir).startsWith('task-origin-')).toBe(true);
    expect(await listCwdTarFiles()).toEqual(cwdTarsBefore);
  });

  it('fails closed when the task folder contains a symlink to an in-folder file', async () => {
    const tempDirsBefore = await listTaskOriginTempDirs();
    const cwdTarsBefore = await listCwdTarFiles();
    const target = path.join(tempDir, 'real.txt');
    await fs.writeFile(target, 'real content');
    await fs.symlink(target, path.join(tempDir, 'link.txt'));

    await expect(createDeterministicTarball(tempDir)).rejects.toThrow(/Symbolic links.*link\.txt/i);
    expect(await listTaskOriginTempDirs()).toEqual(tempDirsBefore);
    expect(await listCwdTarFiles()).toEqual(cwdTarsBefore);
  });

  it('fails closed when the task folder contains a nested symlink to an external file', async () => {
    const externalDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tarball-ext-'));
    try {
      const outsideFile = path.join(externalDir, 'evil.json');
      await fs.writeFile(outsideFile, '{}');
      await fs.mkdir(path.join(tempDir, 'validations'), { recursive: true });
      await fs.symlink(outsideFile, path.join(tempDir, 'validations', 'signer.json'));

      await expect(createDeterministicTarball(tempDir)).rejects.toThrow(
        /Symbolic links.*validations[\\/]signer\.json/i
      );
    } finally {
      await fs.rm(externalDir, { recursive: true, force: true });
    }
  });

  it('fails closed when the task folder contains a directory symlink or broken symlink', async () => {
    await fs.mkdir(path.join(tempDir, 'sub'));
    await fs.symlink(path.join(tempDir, 'sub'), path.join(tempDir, 'sub-link'));

    await expect(createDeterministicTarball(tempDir)).rejects.toThrow(/Symbolic links.*sub-link/i);

    await fs.unlink(path.join(tempDir, 'sub-link'));
    await fs.symlink(path.join(tempDir, 'does-not-exist'), path.join(tempDir, 'dangling'));

    await expect(createDeterministicTarball(tempDir)).rejects.toThrow(/Symbolic links.*dangling/i);
  });

  it('fails closed when the task folder itself is a symlink', async () => {
    const linkDir = path.join(os.tmpdir(), `tarball-dir-link-${Date.now()}`);
    await fs.symlink(tempDir, linkDir);
    try {
      await expect(createDeterministicTarball(linkDir)).rejects.toThrow(/Symbolic links/i);
    } finally {
      await fs.rm(linkDir, { force: true });
    }
  });

  it('fails closed on intermediate broken or looping symlinks under allowedDir', async () => {
    const brokenLink = path.join(tempDir, 'broken');
    const loopLink = path.join(tempDir, 'loop');
    await fs.symlink(path.join(tempDir, 'missing'), brokenLink);
    await fs.symlink(loopLink, loopLink);

    await expect(
      createDeterministicTarball(path.join(brokenLink, 'chain1'), tempDir)
    ).rejects.toThrow(/Symbolic links/i);
    await expect(
      createDeterministicTarball(path.join(loopLink, 'chain1'), tempDir)
    ).rejects.toThrow(/Symbolic links/i);
  });

  if (process.platform !== 'win32') {
    it('fails closed on non-regular non-directory entries such as a FIFO', async () => {
      const fifoPath = path.join(tempDir, 'pipe.fifo');
      execFileSync('mkfifo', [fifoPath]);

      await expect(createDeterministicTarball(tempDir)).rejects.toThrow(
        /Unsupported file entry.*pipe\.fifo/i
      );
    });
  }
});

describe('buildDeterministicTarballBuffer', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tarball-buf-test-'));
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  it('streams deterministic tar bytes in memory without creating temp directories or cwd tarballs', async () => {
    const tempDirsBefore = await listTaskOriginTempDirs();
    const cwdTarsBefore = await listCwdTarFiles();
    const mkdtempSpy = jest.spyOn(fs, 'mkdtemp');
    await fs.writeFile(path.join(tempDir, 'a.txt'), 'alpha');
    await fs.writeFile(path.join(tempDir, 'b.txt'), 'beta');

    const buffer1 = await buildDeterministicTarballBuffer(tempDir);
    const buffer2 = await buildDeterministicTarballBuffer(tempDir);

    expect(buffer1.length).toBeGreaterThan(0);
    expect(buffer1).toEqual(buffer2);
    expect(mkdtempSpy).not.toHaveBeenCalled();
    expect(await listTaskOriginTempDirs()).toEqual(tempDirsBefore);
    expect(await listCwdTarFiles()).toEqual(cwdTarsBefore);
  });

  it('leaves no temp directories or cwd tarballs on failure', async () => {
    const tempDirsBefore = await listTaskOriginTempDirs();
    const cwdTarsBefore = await listCwdTarFiles();
    await fs.writeFile(path.join(tempDir, 'a.txt'), 'alpha');
    await fs.symlink(path.join(tempDir, 'a.txt'), path.join(tempDir, 'link.txt'));

    await expect(buildDeterministicTarballBuffer(tempDir)).rejects.toThrow(
      /Symbolic links.*link\.txt/i
    );
    expect(await listTaskOriginTempDirs()).toEqual(tempDirsBefore);
    expect(await listCwdTarFiles()).toEqual(cwdTarsBefore);
  });
});

describe('buildAndValidateSignature', () => {
  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('valid signatures', () => {
    it('validates a valid signature with matching tarball', async () => {
      await expect(validate()).resolves.not.toThrow();
    });

    it.each([
      ['taskCreator', 'creator-signature.json', TASK_CREATOR_EMAIL],
      ['baseFacilitator', 'base-facilitator-signature.json', 'base-facilitators'],
      ['securityCouncilFacilitator', 'base-sc-facilitator-signature.json', 'base-sc-facilitators'],
    ] as const)(
      'verifies %s fixture signature with zero leftover tarballs in cwd or tmpdir',
      async (role, signatureFileName, commonName) => {
        const tempDirsBefore = await listTaskOriginTempDirs();
        const cwdTarsBefore = await listCwdTarFiles();

        await expect(
          validate({
            role,
            signatureFile: path.join(VALID_SIGNATURES_DIR, signatureFileName),
            commonName,
          })
        ).resolves.not.toThrow();

        expect(await listTaskOriginTempDirs()).toEqual(tempDirsBefore);
        expect(await listCwdTarFiles()).toEqual(cwdTarsBefore);
      }
    );

    it('verifies all three fixture signatures against one prebuilt tarball buffer via verifyTarballSignature', async () => {
      const tarball = await buildDeterministicTarballBuffer(VALID_TASK_FOLDER);
      const mkdtempSpy = jest.spyOn(fs, 'mkdtemp');

      for (const [role, signatureFileName, commonName] of [
        ['taskCreator', 'creator-signature.json', TASK_CREATOR_EMAIL],
        ['baseFacilitator', 'base-facilitator-signature.json', 'base-facilitators'],
        [
          'securityCouncilFacilitator',
          'base-sc-facilitator-signature.json',
          'base-sc-facilitators',
        ],
      ] as const) {
        await expect(
          verifyTarballSignature({
            tarball,
            signatureFile: path.join(VALID_SIGNATURES_DIR, signatureFileName),
            commonName,
            role,
          })
        ).resolves.toBeUndefined();
      }
      expect(mkdtempSpy).not.toHaveBeenCalled();
    });

    it('verifies when allowedDir is under an OS ancestor symlink such as os.tmpdir()', async () => {
      const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'task-origin-ancestor-'));
      try {
        const taskDir = path.join(sandbox, 'config', 'chain1');
        const sigDir = path.join(sandbox, 'signatures', 'chain1');
        await fs.cp(VALID_TASK_FOLDER, taskDir, { recursive: true });
        await fs.cp(VALID_SIGNATURES_DIR, sigDir, { recursive: true });

        await expect(
          buildAndValidateSignature({
            taskFolderPath: taskDir,
            signatureFile: path.join(sigDir, 'creator-signature.json'),
            commonName: TASK_CREATOR_EMAIL,
            role: 'taskCreator',
            allowedDir: sandbox,
          })
        ).resolves.toBeUndefined();
      } finally {
        await fs.rm(sandbox, { recursive: true, force: true });
      }
    });

    it('rejects a symlinked signature file and non-regular signature paths', async () => {
      const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'task-origin-sig-link-'));
      try {
        const sigLink = path.join(sandbox, 'creator-signature.json');
        await fs.symlink(path.join(VALID_SIGNATURES_DIR, 'creator-signature.json'), sigLink);
        const sigDir = path.join(sandbox, 'sig-dir');
        await fs.mkdir(sigDir);

        await expect(validate({ signatureFile: sigLink })).rejects.toThrow(
          /Symbolic links are not allowed for signature file/i
        );
        await expect(validate({ signatureFile: sigDir })).rejects.toThrow(
          /Signature path exists but is not a file/i
        );
      } finally {
        await fs.rm(sandbox, { recursive: true, force: true });
      }
    });
  });

  describe('tarball mismatch', () => {
    it('fails validation when signature does not match tarball content', async () => {
      await expect(validate({ taskFolderPath: MODIFIED_TASK_FOLDER })).rejects.toThrow();
    });

    it('leaves zero leftover tarballs in cwd or tmpdir when validation fails', async () => {
      const tempDirsBefore = await listTaskOriginTempDirs();
      const cwdTarsBefore = await listCwdTarFiles();

      await expect(validate({ taskFolderPath: MODIFIED_TASK_FOLDER })).rejects.toThrow();

      expect(await listTaskOriginTempDirs()).toEqual(tempDirsBefore);
      expect(await listCwdTarFiles()).toEqual(cwdTarsBefore);
    });
  });

  describe('SAN mismatch', () => {
    it('fails validation with wrong email for task creator', async () => {
      await expect(validate({ commonName: WRONG_TASK_CREATOR_EMAIL })).rejects.toThrow();
    });

    it('fails validation with a common name that is a prefix of the real identity', async () => {
      const commonName = TASK_CREATOR_EMAIL.replace(/\.com$/, ''); // alexis.williams.1@coinbase
      await expect(validate({ commonName })).rejects.toThrow(
        `Verification failed: certificate identity error, expected user:///${commonName} but received user:///${TASK_CREATOR_EMAIL}`
      );
    });

    it('fails validation with a common name that uses a regex wildcard', async () => {
      const commonName = TASK_CREATOR_EMAIL.replace('.1@', '..@'); // alexis.williams..@coinbase.com
      await expect(validate({ commonName })).rejects.toThrow(
        `Verification failed: certificate identity error, expected user:///${commonName} but received user:///${TASK_CREATOR_EMAIL}`
      );
    });

    it('fails validation when task creator signature is verified as facilitator role', async () => {
      // Try to verify a task creator signature with facilitator role
      // This should fail because SAN prefix is user:/// but we expect ldap:///
      await expect(validate({ role: 'baseFacilitator' })).rejects.toThrow();
    });

    it('fails validation when facilitator signature is verified as task creator role', async () => {
      // Try to verify a facilitator signature with task creator role
      // This should fail because SAN prefix is ldap:/// but we expect user:///
      await expect(
        validate({
          signatureFile: path.join(VALID_SIGNATURES_DIR, 'base-facilitator-signature.json'),
          commonName: 'base-facilitators',
        })
      ).rejects.toThrow();
    });
  });

  describe('certificate chain pinning', () => {
    it('rejects a bundle whose certificate chain is fully self-signed', async () => {
      // The pins refuse to inject the self-minted root/intermediate as trust anchors,
      // so no trusted certificate path can be built for the forged leaf.
      await expect(
        validate({
          signatureFile: path.join(PINNING_SIGNATURES_DIR, 'self-signed-chain.json'),
          commonName: 'base-facilitators',
          role: 'baseFacilitator',
        })
      ).rejects.toThrow(/certificate chain/i);
    });

    it('rejects a bundle missing the root certificate', async () => {
      // [leaf, runtime, static] with the root ([3]) dropped.
      await expect(
        validate({
          signatureFile: path.join(PINNING_SIGNATURES_DIR, 'missing-root.json'),
          commonName: 'base-facilitators',
          role: 'baseFacilitator',
        })
      ).rejects.toThrow('certificate chain must contain a runtime intermediate and root');
    });

    it('rejects a bundle with only a leaf certificate', async () => {
      // Only [leaf] present, so both the runtime intermediate ([1]) and root ([3]) are missing.
      await expect(
        validate({
          signatureFile: path.join(PINNING_SIGNATURES_DIR, 'leaf-only.json'),
          commonName: 'base-facilitators',
          role: 'baseFacilitator',
        })
      ).rejects.toThrow('certificate chain must contain a runtime intermediate and root');
    });
  });
});
