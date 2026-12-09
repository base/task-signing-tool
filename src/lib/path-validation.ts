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

const MAX_SYMLINK_DEPTH = 40;

function splitPathSegments(rawPath: string): string[] {
  const sepPattern = process.platform === 'win32' ? /[\\/]+/ : '/';
  return rawPath.split(sepPattern).filter(segment => segment !== '' && segment !== '.');
}

async function resolveCanonicalCandidate(
  targetPath: string,
  realAllowedDir: string
): Promise<string> {
  let current: string;
  let segments: string[];
  if (path.isAbsolute(targetPath)) {
    const { root } = path.parse(targetPath);
    current = root;
    segments = splitPathSegments(targetPath.slice(root.length));
  } else {
    current = await fs.realpath(process.cwd()).catch(() => process.cwd());
    segments = splitPathSegments(targetPath);
  }

  let symlinksFollowed = 0;
  while (segments.length > 0) {
    const segment = segments.shift()!;
    if (segment === '..') {
      current = path.dirname(current);
      continue;
    }
    const next = path.join(current, segment);
    try {
      current = await fs.realpath(next);
      continue;
    } catch {
      // Fall through to inspect broken/looping symlinks or nonexistent segments.
    }
    try {
      const stat = await fs.lstat(next);
      if (stat.isSymbolicLink()) {
        if (symlinksFollowed >= MAX_SYMLINK_DEPTH) {
          return next;
        }
        symlinksFollowed += 1;
        const linkTarget = await fs.readlink(next);
        if (path.isAbsolute(linkTarget)) {
          const { root } = path.parse(linkTarget);
          current = root;
          segments = [...splitPathSegments(linkTarget.slice(root.length)), ...segments];
        } else {
          segments = [...splitPathSegments(linkTarget), ...segments];
        }
        continue;
      }
    } catch {
      // Segment does not exist or cannot be traversed.
    }
    if (!isWithinResolvedDir(next, realAllowedDir)) {
      return next;
    }
    return path.resolve(next, ...segments);
  }
  return current;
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
  const realAllowedDir = await fs.realpath(allowedDir);

  let realTarget: string;
  try {
    realTarget = await fs.realpath(targetPath);
  } catch (err: unknown) {
    if (targetPath === '') {
      throw err;
    }
    const canonicalCandidate = await resolveCanonicalCandidate(targetPath, realAllowedDir);
    if (!isWithinResolvedDir(canonicalCandidate, realAllowedDir)) {
      throw new Error(
        `Path traversal detected: ${canonicalCandidate} is outside allowed directory ${realAllowedDir}`
      );
    }
    throw err;
  }

  return assertWithinDir(realTarget, realAllowedDir);
}
