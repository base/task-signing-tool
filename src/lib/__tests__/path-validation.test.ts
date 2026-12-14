import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import {
  assertNoSymlinksWithinDir,
  assertNoSymlinksWithinDirSync,
  assertRealPathWithinDir,
  assertWithinDir,
  PathValidationError,
} from '../path-validation';

describe('assertWithinDir', () => {
  it('accepts paths equal to or nested inside allowedDir', () => {
    expect(assertWithinDir('/a/b', '/a/b')).toBe('/a/b');
    expect(assertWithinDir('/a/b/c', '/a/b')).toBe('/a/b/c');
    expect(assertWithinDir('/foo/bar', '/')).toBe('/foo/bar');
  });

  it('rejects sibling prefixes and parent traversal', () => {
    expect(() => assertWithinDir('/a/bc', '/a/b')).toThrow(/Path traversal detected/);
    expect(() => assertWithinDir('/a/b/../outside', '/a/b')).toThrow(/Path traversal detected/);
  });
});

describe('assertRealPathWithinDir', () => {
  let sandboxRoot: string;
  let allowedDir: string;
  let insideDir: string;
  let outsideDir: string;

  beforeEach(async () => {
    sandboxRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'path-val-'));
    allowedDir = path.join(sandboxRoot, 'allowed');
    insideDir = path.join(allowedDir, 'inside');
    outsideDir = path.join(sandboxRoot, 'outside');
    await fs.mkdir(insideDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(sandboxRoot, { recursive: true, force: true });
  });

  it('resolves in-dir symlinks and handles symlinked allowedDir aliases symmetrically', async () => {
    const insideLink = path.join(allowedDir, 'inside-link');
    const allowedAlias = path.join(sandboxRoot, 'allowed-alias');
    await fs.symlink(insideDir, insideLink);
    await fs.symlink(allowedDir, allowedAlias);

    const realAllowedDir = await fs.realpath(allowedDir);
    const realInside = await fs.realpath(insideDir);

    await expect(assertRealPathWithinDir(insideLink, allowedDir)).resolves.toBe(realInside);
    await expect(assertRealPathWithinDir(realInside, allowedAlias)).resolves.toBe(realInside);
    await expect(
      assertRealPathWithinDir(path.join(allowedAlias, 'inside'), realAllowedDir)
    ).resolves.toBe(realInside);
  });

  it('rejects symlinks that escape allowedDir, including symlink + parent traversal', async () => {
    const escapeLink = path.join(allowedDir, 'escape-link');
    const outsideSub = path.join(outsideDir, 'sub');
    const escapeSubLink = path.join(allowedDir, 'escape-sub-link');
    await fs.mkdir(outsideSub, { recursive: true });
    await fs.writeFile(path.join(outsideDir, 'file.txt'), 'outside');
    await fs.writeFile(path.join(allowedDir, 'file.txt'), 'inside');
    await fs.symlink(outsideDir, escapeLink);
    await fs.symlink(outsideSub, escapeSubLink);

    await expect(assertRealPathWithinDir(escapeLink, allowedDir)).rejects.toThrow(
      /Path traversal detected/
    );
    await expect(
      assertRealPathWithinDir(`${escapeSubLink}${path.sep}..${path.sep}file.txt`, allowedDir)
    ).rejects.toThrow(/Path traversal detected/);
  });

  it('propagates OS errors for nonexistent, dangling, and looping paths', async () => {
    const dangling = path.join(allowedDir, 'dangling');
    const loopA = path.join(allowedDir, 'loop-a');
    const loopB = path.join(allowedDir, 'loop-b');
    await fs.symlink(path.join(insideDir, 'missing'), dangling);
    await fs.symlink(loopB, loopA);
    await fs.symlink(loopA, loopB);

    await expect(
      assertRealPathWithinDir(path.join(allowedDir, 'does-not-exist'), allowedDir)
    ).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(assertRealPathWithinDir(dangling, allowedDir)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(assertRealPathWithinDir(loopA, allowedDir)).rejects.toMatchObject({
      code: 'ELOOP',
    });
  });
});

describe('assertNoSymlinksWithinDir (async and sync)', () => {
  let sandboxRoot: string;
  let allowedDir: string;
  let insideDir: string;
  let outsideDir: string;

  beforeEach(async () => {
    sandboxRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'path-nosym-'));
    allowedDir = path.join(sandboxRoot, 'allowed');
    insideDir = path.join(allowedDir, 'inside');
    outsideDir = path.join(sandboxRoot, 'outside');
    await fs.mkdir(insideDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(sandboxRoot, { recursive: true, force: true });
  });

  it('accepts clean nested paths, nonexistent tails, non-directory intermediates, and symlinked root aliases', async () => {
    const filePath = path.join(insideDir, 'file.json');
    await fs.writeFile(filePath, '{}');
    const missingTail = path.join(insideDir, 'missing', 'nested.json');
    const beneathFile = path.join(filePath, 'child');
    const alias = path.join(sandboxRoot, 'alias');
    await fs.symlink(allowedDir, alias);
    const aliasFile = path.join(alias, 'inside', 'file.json');

    for (const [target, dir] of [
      [filePath, allowedDir],
      [missingTail, allowedDir],
      [beneathFile, allowedDir],
      [aliasFile, alias],
    ] as const) {
      await expect(assertNoSymlinksWithinDir(target, dir)).resolves.toBe(path.resolve(target));
      expect(assertNoSymlinksWithinDirSync(target, dir)).toBe(path.resolve(target));
    }
  });

  it('rejects lexical traversal, in-dir symlinks, escaping symlinks, broken symlinks, and symlink loops', async () => {
    const targetFile = path.join(insideDir, 'real.json');
    await fs.writeFile(targetFile, '{}');
    const inDirLink = path.join(insideDir, 'in-dir.json');
    const escapeLink = path.join(allowedDir, 'escape');
    const brokenLink = path.join(allowedDir, 'broken');
    const loopA = path.join(allowedDir, 'loop-a');
    const loopB = path.join(allowedDir, 'loop-b');
    await fs.symlink(targetFile, inDirLink);
    await fs.symlink(outsideDir, escapeLink);
    await fs.symlink(path.join(insideDir, 'does-not-exist'), brokenLink);
    await fs.symlink(loopB, loopA);
    await fs.symlink(loopA, loopB);

    const rejectedPaths = [
      path.join(allowedDir, '..', 'outside'),
      inDirLink,
      path.join(escapeLink, 'file.json'),
      path.join(brokenLink, 'child'),
      path.join(loopA, 'child'),
    ];

    for (const candidate of rejectedPaths) {
      await expect(assertNoSymlinksWithinDir(candidate, allowedDir)).rejects.toThrow(
        PathValidationError
      );
      expect(() => assertNoSymlinksWithinDirSync(candidate, allowedDir)).toThrow(
        PathValidationError
      );
    }
  });
});
