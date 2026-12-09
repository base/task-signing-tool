import { describe, expect, it } from '@jest/globals';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { assertRealPathWithinDir, assertWithinDir } from '../path-validation';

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
  it('resolves in-dir symlinks and rejects escaping symlinks', async () => {
    const sandboxRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'path-val-'));
    const allowedDir = path.join(sandboxRoot, 'allowed');
    const insideDir = path.join(allowedDir, 'inside');
    const outsideDir = path.join(sandboxRoot, 'outside');
    const insideLink = path.join(allowedDir, 'inside-link');
    const escapeLink = path.join(allowedDir, 'escape-link');
    const allowedAlias = path.join(sandboxRoot, 'allowed-alias');

    await fs.mkdir(insideDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.symlink(insideDir, insideLink);
    await fs.symlink(outsideDir, escapeLink);
    await fs.symlink(allowedDir, allowedAlias);
    const outsideFile = path.join(outsideDir, 'file.txt');
    await fs.writeFile(outsideFile, 'x');
    // Also place a same-named file inside allowedDir so a lexical collapse of escapeSubLink/.. would falsely succeed.
    await fs.writeFile(path.join(allowedDir, 'file.txt'), 'inside');
    const outsideSub = path.join(outsideDir, 'sub');
    const escapeSubLink = path.join(allowedDir, 'escape-sub-link');
    const danglingEscapeAbs = path.join(allowedDir, 'dangling-escape-abs');
    const danglingEscapeRel = path.join(allowedDir, 'dangling-escape-rel');
    const danglingInside = path.join(allowedDir, 'dangling-inside');
    const loopA = path.join(allowedDir, 'loop-a');
    const loopB = path.join(allowedDir, 'loop-b');
    await fs.mkdir(outsideSub, { recursive: true });
    await fs.symlink(outsideSub, escapeSubLink);
    await fs.symlink(path.join(outsideDir, 'missing'), danglingEscapeAbs);
    await fs.symlink(path.join('..', 'outside', 'missing'), danglingEscapeRel);
    await fs.symlink(path.join(insideDir, 'missing'), danglingInside);
    await fs.symlink(loopB, loopA);
    await fs.symlink(loopA, loopB);
    const outsideLoop = path.join(outsideDir, 'outside-loop');
    const escapeLoopLink = path.join(allowedDir, 'escape-loop');
    await fs.symlink(outsideLoop, outsideLoop);
    await fs.symlink(outsideLoop, escapeLoopLink);

    try {
      const realAllowedDir = await fs.realpath(allowedDir);
      const realInside = await fs.realpath(insideDir);
      await expect(assertRealPathWithinDir(insideLink, allowedDir)).resolves.toBe(realInside);
      // Canonicalized target against a symlinked allowedDir (e.g. macOS /private/var vs /var).
      await expect(assertRealPathWithinDir(realInside, allowedAlias)).resolves.toBe(realInside);
      // Symlinked target against a canonicalized allowedDir (the mirror macOS case).
      await expect(
        assertRealPathWithinDir(path.join(allowedAlias, 'inside'), realAllowedDir)
      ).resolves.toBe(realInside);
      await expect(assertRealPathWithinDir(escapeLink, allowedDir)).rejects.toThrow(
        /Path traversal detected/
      );
      // Nonexistent lexical escape fails with path traversal rather than ENOENT.
      await expect(
        assertRealPathWithinDir(path.join(sandboxRoot, 'does-not-exist'), allowedDir)
      ).rejects.toThrow(/Path traversal detected/);
      // Nonexistent in-dir target surfaces ENOENT.
      await expect(
        assertRealPathWithinDir(path.join(allowedDir, 'does-not-exist'), allowedDir)
      ).rejects.toMatchObject({ code: 'ENOENT' });
      // Nonexistent target through a symlinked allowedDir alias surfaces ENOENT symmetrically.
      await expect(
        assertRealPathWithinDir(path.join(allowedAlias, 'does-not-exist'), realAllowedDir)
      ).rejects.toMatchObject({ code: 'ENOENT' });
      // Nonexistent target behind an escaping symlink fails with path traversal rather than ENOENT.
      await expect(
        assertRealPathWithinDir(path.join(escapeLink, 'does-not-exist'), allowedDir)
      ).rejects.toThrow(/Path traversal detected/);
      // Non-ENOENT errors (such as ENOTDIR) outside allowedDir fail with path traversal, not the OS error.
      await expect(
        assertRealPathWithinDir(path.join(outsideFile, 'nested'), allowedDir)
      ).rejects.toThrow(/Path traversal detected/);
      // POSIX symlink + '..' must resolve the symlink before '..', not collapse it lexically.
      await expect(
        assertRealPathWithinDir(`${escapeSubLink}${path.sep}..${path.sep}file.txt`, allowedDir)
      ).rejects.toThrow(/Path traversal detected/);
      await expect(
        assertRealPathWithinDir(`${escapeSubLink}${path.sep}..${path.sep}missing`, allowedDir)
      ).rejects.toThrow(/Path traversal detected/);
      // Dangling symlinks inside allowedDir pointing outside fail with path traversal, not ENOENT.
      await expect(assertRealPathWithinDir(danglingEscapeAbs, allowedDir)).rejects.toThrow(
        /Path traversal detected/
      );
      await expect(assertRealPathWithinDir(danglingEscapeRel, allowedDir)).rejects.toThrow(
        /Path traversal detected/
      );
      // Dangling symlinks pointing within allowedDir still surface ENOENT.
      await expect(assertRealPathWithinDir(danglingInside, allowedDir)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      // Traversal through a nonexistent outside path followed by '..' back inside fails with path traversal.
      await expect(
        assertRealPathWithinDir(
          `${outsideDir}${path.sep}missing${path.sep}..${path.sep}..${path.sep}allowed${path.sep}inside`,
          allowedDir
        )
      ).rejects.toThrow(/Path traversal detected/);
      // Symlink loops inside allowedDir terminate and surface ELOOP.
      await expect(assertRealPathWithinDir(loopA, allowedDir)).rejects.toMatchObject({
        code: 'ELOOP',
      });
      // Symlink loops escaping outside allowedDir fail with path traversal, not ELOOP.
      await expect(assertRealPathWithinDir(escapeLoopLink, allowedDir)).rejects.toThrow(
        /Path traversal detected/
      );
    } finally {
      await fs.rm(sandboxRoot, { recursive: true, force: true });
    }
  });
});
