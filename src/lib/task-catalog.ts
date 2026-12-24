import fs from 'fs';
import path from 'path';
import { getValidationSummary, parseFromString } from './parser';
import { NetworkType, TaskLifecycle, TaskStatus, Upgrade } from './types';
import { assertNoSymlinksWithinDirSync, PathValidationError } from './path-validation';

let cachedRoot: string | null = null;
let cachedCatalog: ReturnType<typeof createTaskCatalog> | null = null;

function isDirectory(dirPath: string): boolean {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function isRegularDirectory(dirPath: string): boolean {
  try {
    return fs.lstatSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function isRegularFile(filePath: string): boolean {
  try {
    return fs.lstatSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function resetContractDeploymentsRootCacheForTests(): void {
  cachedRoot = null;
  cachedCatalog = null;
}

function hasTaskLayout(root: string): boolean {
  return isDirectory(path.join(root, 'active', 'evm', 'tasks'));
}

export function findContractDeploymentsRootFrom(startDir: string): string | null {
  let currentDir = path.resolve(startDir);
  const root = path.parse(currentDir).root;

  while (currentDir !== root) {
    if (hasTaskLayout(currentDir)) {
      return currentDir;
    }

    currentDir = path.dirname(currentDir);
  }

  return hasTaskLayout(root) ? root : null;
}

export function findContractDeploymentsRoot(): string {
  if (cachedRoot) return cachedRoot;

  // Fallback for default behavior when the tool is cloned inside the task repo root.
  cachedRoot = findContractDeploymentsRootFrom(process.cwd()) ?? path.join(process.cwd(), '..');
  return cachedRoot;
}

const DEFAULT_DESCRIPTION = 'Smart contract upgrade deployment';
const MAX_STATUS_SEARCH_LINES = 20;
const DATED_PREFIX_PATTERN = /^\d{4}-\d{2}-\d{2}-/;
const ACTIVE_TASK_ID_PATTERN = /^\d{4}-\d{2}-\d{2}-[a-zA-Z0-9_-]+$/;
const STANDBY_TASK_ID_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

const TASK_LIFECYCLES: ReadonlyArray<{ lifecycle: TaskLifecycle; idPattern: RegExp }> = [
  { lifecycle: 'active', idPattern: ACTIVE_TASK_ID_PATTERN },
  { lifecycle: 'standby', idPattern: STANDBY_TASK_ID_PATTERN },
];

export type TaskCatalogErrorKind = 'invalid-id' | 'outside-root' | 'not-found' | 'invalid-profile';

export const TASK_CATALOG_ERROR_STATUS: Record<TaskCatalogErrorKind, number> = {
  'invalid-id': 400,
  'outside-root': 403,
  'not-found': 404,
  'invalid-profile': 422,
};

export class TaskCatalogError extends Error {
  constructor(
    public readonly kind: TaskCatalogErrorKind,
    message: string
  ) {
    super(message);
    this.name = 'TaskCatalogError';
  }
}

const VALID_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;

function assertValidId(id: string): void {
  if (!VALID_ID_PATTERN.test(id)) {
    throw new TaskCatalogError('invalid-id', `Invalid Task id or network: ${id}`);
  }
}

function resolveTaskLifecycle(taskId: string): TaskLifecycle {
  if (ACTIVE_TASK_ID_PATTERN.test(taskId)) return 'active';
  if (STANDBY_TASK_ID_PATTERN.test(taskId)) return 'standby';
  throw new TaskCatalogError('invalid-id', `Invalid Task id or network: ${taskId}`);
}

function taskDirs(root: string, taskId: string, network: string, lifecycle: TaskLifecycle) {
  const evmDir = path.join(root, 'active', 'evm');
  const taskDir = path.join(root, lifecycle, 'evm', 'tasks', taskId);
  return {
    evmDir,
    taskDir,
    signaturesDir: path.join(taskDir, 'signatures', network),
    taskOriginDir: path.join(taskDir, 'config', network),
  };
}

function assertContainedPath(root: string, filePath: string): void {
  try {
    const normalized = assertNoSymlinksWithinDirSync(filePath, root);
    if (normalized !== filePath) {
      throw new TaskCatalogError('outside-root', `Non-normalized path is not allowed: ${filePath}`);
    }
  } catch (error) {
    if (error instanceof PathValidationError) {
      throw new TaskCatalogError('outside-root', error.message);
    }
    throw error;
  }
}

function isListingPathInsideRoot(root: string, filePath: string): boolean {
  try {
    assertContainedPath(root, filePath);
    return true;
  } catch (error) {
    if (error instanceof TaskCatalogError && error.kind === 'outside-root') {
      console.warn('Skipping Task catalog path outside root', { path: filePath });
    }
    return false;
  }
}

function isValidProfileEntry(entry: fs.Dirent, validationsDir: string): boolean {
  if (!entry.name.endsWith('.json')) return false;
  if (!VALID_ID_PATTERN.test(entry.name.slice(0, -5))) return false;
  if (entry.isFile()) return true;
  if (entry.isSymbolicLink() || entry.isDirectory()) return false;
  return isRegularFile(path.join(validationsDir, entry.name));
}

function hasValidationProfile(validationsDir: string): boolean {
  try {
    return fs
      .readdirSync(validationsDir, { withFileTypes: true })
      .some(entry => isValidProfileEntry(entry, validationsDir));
  } catch {
    return false;
  }
}

function compareLexical(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Deterministic ordering across lifecycles and networks:
 * standby invocations first (alphabetical A-Z), then active tasks newest-first,
 * breaking ties by network.
 */
export function compareTasks(a: Upgrade, b: Upgrade): number {
  if (a.lifecycle !== b.lifecycle) {
    return a.lifecycle === 'standby' ? -1 : 1;
  }
  const idOrder =
    a.lifecycle === 'standby' ? compareLexical(a.id, b.id) : compareLexical(b.id, a.id);
  return idOrder !== 0 ? idOrder : compareLexical(a.network, b.network);
}

export function createTaskCatalog(root: string) {
  root = path.resolve(root);
  const checkedTaskDirs = (taskId: string, network: string) => {
    const lifecycle = resolveTaskLifecycle(taskId);
    assertValidId(network);
    const dirs = taskDirs(root, taskId, network, lifecycle);
    for (const dir of Object.values(dirs)) {
      assertContainedPath(root, dir);
    }
    return dirs;
  };
  return {
    root,
    listTasks: (network: NetworkType) => listTasks(root, network),
    listProfiles: (taskId: string, network: string) => {
      const { taskOriginDir } = checkedTaskDirs(taskId, network);
      const validationsDir = path.join(taskOriginDir, 'validations');
      assertContainedPath(root, validationsDir);
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(validationsDir, { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new TaskCatalogError(
            'not-found',
            `Validations directory does not exist: ${path.relative(root, validationsDir)}`
          );
        }
        throw error;
      }
      return entries
        .filter(entry => isValidProfileEntry(entry, validationsDir))
        .map(entry => entry.name.slice(0, -5))
        .sort()
        .map(name => ({
          name,
          displayName: name
            .split('-')
            .map(word => word.charAt(0).toUpperCase() + word.slice(1))
            .join(' '),
        }));
    },
    loadProfile: (taskId: string, network: string, name: string) => {
      const lifecycle = resolveTaskLifecycle(taskId);
      assertValidId(network);
      assertValidId(name);
      const { taskOriginDir } = taskDirs(root, taskId, network, lifecycle);
      const profilePath = path.join(taskOriginDir, 'validations', `${name}.json`);
      assertContainedPath(root, profilePath);
      const relativeProfilePath = path.relative(root, profilePath);
      const stat = fs.lstatSync(profilePath, { throwIfNoEntry: false });
      if (!stat) {
        throw new TaskCatalogError(
          'not-found',
          `Validation profile not found: ${relativeProfilePath}`
        );
      }
      if (!stat.isFile()) {
        throw new TaskCatalogError(
          'invalid-profile',
          `Validation profile is not a regular file: ${relativeProfilePath}`
        );
      }
      let content: string;
      try {
        content = fs.readFileSync(profilePath, 'utf-8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new TaskCatalogError(
            'not-found',
            `Validation profile not found: ${relativeProfilePath}`
          );
        }
        throw error;
      }
      const parsed = parseFromString(content);
      if (!parsed.success) {
        throw new TaskCatalogError('invalid-profile', getValidationSummary(parsed));
      }
      return parsed.config;
    },
    taskDirs: (taskId: string, network: string) => {
      const dirs = checkedTaskDirs(taskId, network);
      if (!isDirectory(dirs.taskDir)) {
        throw new TaskCatalogError(
          'not-found',
          `Task folder not found: ${path.relative(root, dirs.taskDir)}`
        );
      }
      return dirs;
    },
  };
}

export function defaultTaskCatalog() {
  cachedCatalog ??= createTaskCatalog(findContractDeploymentsRoot());
  return cachedCatalog;
}

function formatUpgradeName(folderName: string): string {
  const slug = folderName.replace(DATED_PREFIX_PATTERN, '');
  return slug
    .split('-')
    .filter(Boolean)
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function extractTitle(content: string): string | undefined {
  const titleLine = content
    .replace(/\r\n/g, '\n')
    .split('\n')
    .find(line => /^#\s+/.test(line.trim()));
  return titleLine?.replace(/^#\s+/, '').trim() || undefined;
}

function cleanMarkdownBlock(block: string): string {
  return block.replace(/[ \t]+$/gm, '').replace(/^\n+|\n+$/g, '');
}

function extractDescription(content: string): string {
  const normalized = content.replace(/\r\n/g, '\n');
  const descriptionMatch = normalized.match(/##\s*Description[^\n]*\n([\s\S]*?)(?=\n##\s+|$)/i);
  if (descriptionMatch) {
    return cleanMarkdownBlock(descriptionMatch[1]);
  }

  const lines = normalized.split('\n');
  const paragraph: string[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      if (paragraph.length > 0) break;
      continue;
    }

    if (trimmed.startsWith('#')) continue;
    if (/^status\s*:/i.test(trimmed)) continue;

    paragraph.push(rawLine.replace(/[ \t]+$/g, ''));
  }

  const fallback = cleanMarkdownBlock(paragraph.join('\n'));
  return fallback || DEFAULT_DESCRIPTION;
}

function parseExecutionStatus(content: string): TaskStatus | undefined {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const statusLineIndex = lines
    .slice(0, MAX_STATUS_SEARCH_LINES)
    .findIndex(line => /status:/i.test(line));
  if (statusLineIndex === -1) {
    return undefined;
  }

  const statusLine = lines[statusLineIndex];
  const normalizedStatus = statusLine.toUpperCase();
  const isExecuted = normalizedStatus.includes(TaskStatus.Executed);
  const isReady = normalizedStatus.includes(TaskStatus.ReadyToSign);

  if (isExecuted) return TaskStatus.Executed;
  return isReady ? TaskStatus.ReadyToSign : TaskStatus.Pending;
}

function deriveDateFromFolder(folderName: string): string | undefined {
  const match = folderName.match(/^(\d{4}-\d{2}-\d{2})-/);
  return match ? match[1] : undefined;
}

function getUpgradeOption(
  contractDeploymentsPath: string,
  taskId: string,
  lifecycle: TaskLifecycle,
  network: NetworkType
): Upgrade | undefined {
  const {
    evmDir: evmPath,
    taskDir: taskPath,
    taskOriginDir: networkConfigPath,
  } = taskDirs(contractDeploymentsPath, taskId, network, lifecycle);
  const validationsPath = path.join(networkConfigPath, 'validations');
  if (
    ![taskPath, networkConfigPath, validationsPath].every(dir =>
      isListingPathInsideRoot(contractDeploymentsPath, dir)
    )
  ) {
    return undefined;
  }

  if (!isRegularDirectory(validationsPath)) {
    return undefined;
  }

  if (lifecycle === 'standby' && !hasValidationProfile(validationsPath)) {
    return undefined;
  }

  const date = deriveDateFromFolder(taskId);
  const baseInfo: Upgrade = {
    id: taskId,
    name: formatUpgradeName(taskId),
    description: '',
    ...(date ? { date } : {}),
    lifecycle,
    network,
  };

  // Standby operations keep a canonical template README at taskPath; only the
  // per-network invocation README describes the transaction being signed.
  const readmeCandidates =
    lifecycle === 'standby'
      ? [path.join(networkConfigPath, 'README.md')]
      : [
          path.join(networkConfigPath, 'README.md'),
          path.join(taskPath, 'README.md'),
          path.join(evmPath, 'README.md'),
        ];

  const readmePath = readmeCandidates.find(
    filePath =>
      isListingPathInsideRoot(contractDeploymentsPath, filePath) && isRegularFile(filePath)
  );

  if (!readmePath) {
    return baseInfo;
  }

  try {
    const content = fs.readFileSync(readmePath, 'utf-8');
    const status = parseExecutionStatus(content);
    return {
      ...baseInfo,
      name: extractTitle(content) || baseInfo.name,
      description: extractDescription(content),
      status,
    };
  } catch (parseError) {
    console.error(`Error parsing ${readmePath}:`, parseError);
    return { ...baseInfo, description: DEFAULT_DESCRIPTION };
  }
}

function listTasks(contractDeploymentsPath: string, network: NetworkType): Upgrade[] {
  assertValidId(network);

  const discovered = TASK_LIFECYCLES.flatMap(({ lifecycle, idPattern }) => {
    const tasksPath = path.join(contractDeploymentsPath, lifecycle, 'evm', 'tasks');
    if (!isListingPathInsideRoot(contractDeploymentsPath, tasksPath)) return [];
    if (!isDirectory(tasksPath)) return [];

    try {
      return fs
        .readdirSync(tasksPath, { withFileTypes: true })
        .filter(dirent => dirent.isDirectory() && idPattern.test(dirent.name))
        .map(dirent => ({ taskId: dirent.name, lifecycle }));
    } catch (error) {
      console.error(`Error reading ${lifecycle} task folders for ${network}:`, error);
      return [];
    }
  });

  return discovered
    .map(({ taskId, lifecycle }) =>
      getUpgradeOption(contractDeploymentsPath, taskId, lifecycle, network)
    )
    .filter((option): option is Upgrade => option !== undefined)
    .sort(compareTasks);
}
