import fsSync, { promises as fs } from 'fs';
import path from 'path';

export class PathValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PathValidationError';
  }
}

function isWithinResolvedDir(resolvedTarget: string, resolvedDir: string): boolean {
  const relative = path.relative(resolvedDir, resolvedTarget);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * Validates that a resolved path is within the given directory.
 * Throws if the path escapes the directory (path traversal).
 * Returns the resolved (normalized) path.
 */
export function assertWithinDir(targetPath: string, allowedDir: string): string {
  const resolved = path.resolve(targetPath);
  const dir = path.resolve(allowedDir);
  if (!isWithinResolvedDir(resolved, dir)) {
    throw new PathValidationError(
      `Path traversal detected: ${resolved} is outside allowed directory ${dir}`
    );
  }
  return resolved;
}

/**
 * Validates that an existing path stays within allowedDir after resolving symlinks.
 * Returns the canonical (realpath) path.
 */
export async function assertRealPathWithinDir(
  targetPath: string,
  allowedDir: string
): Promise<string> {
  const realAllowedDir = await fs.realpath(allowedDir);
  const realTarget = await fs.realpath(targetPath);
  return assertWithinDir(realTarget, realAllowedDir);
}

/**
 * Validates that targetPath is lexically within allowedDir and that no existing path component
 * strictly beneath allowedDir is a symbolic link. Ancestor symlinks at or above allowedDir
 * (such as /var -> /private/var or a symlinked repo root alias) remain allowed.
 * Callers must use the returned normalized path for subsequent filesystem operations.
 */
export async function assertNoSymlinksWithinDir(
  targetPath: string,
  allowedDir: string
): Promise<string> {
  const resolved = assertWithinDir(targetPath, allowedDir);
  const dir = path.resolve(allowedDir);
  const relative = path.relative(dir, resolved);
  if (!relative || relative === '.') return resolved;

  let current = dir;
  for (const segment of relative.split(path.sep)) {
    current = path.join(current, segment);
    let stat: fsSync.Stats;
    try {
      stat = await fs.lstat(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return resolved;
      }
      throw error;
    }
    if (stat.isSymbolicLink()) {
      throw new PathValidationError(`Symbolic links are not allowed inside ${dir}: ${current}`);
    }
    if (!stat.isDirectory()) {
      return resolved;
    }
  }
  return resolved;
}

/**
 * Synchronous counterpart to assertNoSymlinksWithinDir.
 */
export function assertNoSymlinksWithinDirSync(targetPath: string, allowedDir: string): string {
  const resolved = assertWithinDir(targetPath, allowedDir);
  const dir = path.resolve(allowedDir);
  const relative = path.relative(dir, resolved);
  if (!relative || relative === '.') return resolved;

  let current = dir;
  for (const segment of relative.split(path.sep)) {
    current = path.join(current, segment);
    const stat = fsSync.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return resolved;
    if (stat.isSymbolicLink()) {
      throw new PathValidationError(`Symbolic links are not allowed inside ${dir}: ${current}`);
    }
    if (!stat.isDirectory()) {
      return resolved;
    }
  }
  return resolved;
}
