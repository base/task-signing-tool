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

async function resolveCanonicalCandidate(resolvedTarget: string): Promise<string> {
  let current = resolvedTarget;
  const suffix: string[] = [];
  while (true) {
    const parent = path.dirname(current);
    if (parent === current) {
      return resolvedTarget;
    }
    suffix.unshift(path.basename(current));
    current = parent;
    try {
      const realAncestor = await fs.realpath(current);
      return path.join(realAncestor, ...suffix);
    } catch {
      // Keep walking up until an existing, readable ancestor is found.
    }
  }
}

/**
 * Validates that an existing path stays within allowedDir after resolving symlinks.
 * Rejects paths whose canonical ancestor escapes allowedDir with a path traversal error
 * rather than surfacing OS errors (such as ENOENT, ENOTDIR, or EACCES).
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
    const canonicalCandidate = await resolveCanonicalCandidate(resolvedTarget);
    if (!isWithinResolvedDir(canonicalCandidate, realAllowedDir)) {
      throw new Error(
        `Path traversal detected: ${canonicalCandidate} is outside allowed directory ${realAllowedDir}`
      );
    }
    throw err;
  }

  return assertWithinDir(realTarget, realAllowedDir);
}
