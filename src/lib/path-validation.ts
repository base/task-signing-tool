import { promises as fs } from 'fs';
import path from 'path';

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
    throw new Error(`Path traversal detected: ${resolved} is outside allowed directory ${dir}`);
  }
  return resolved;
}

/**
 * Validates that an existing path stays within allowedDir after resolving symlinks.
 * Rejects nonexistent lexical escapes with a path traversal error rather than ENOENT.
 * Returns the canonical (realpath) path.
 */
export async function assertRealPathWithinDir(
  targetPath: string,
  allowedDir: string
): Promise<string> {
  const resolvedTarget = path.resolve(targetPath);
  const resolvedAllowedDir = path.resolve(allowedDir);
  const realAllowedDir = await fs.realpath(resolvedAllowedDir);

  let realTarget: string;
  try {
    realTarget = await fs.realpath(resolvedTarget);
  } catch (err: unknown) {
    if (
      (err as NodeJS.ErrnoException)?.code === 'ENOENT' &&
      !isWithinResolvedDir(resolvedTarget, resolvedAllowedDir) &&
      !isWithinResolvedDir(resolvedTarget, realAllowedDir)
    ) {
      throw new Error(
        `Path traversal detected: ${resolvedTarget} is outside allowed directory ${resolvedAllowedDir}`
      );
    }
    throw err;
  }

  return assertWithinDir(realTarget, realAllowedDir);
}
