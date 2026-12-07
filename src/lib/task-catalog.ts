import fs from 'fs';
import path from 'path';
import { getValidationSummary, parseFromString } from './parser';
import { NetworkType, TaskStatus, Upgrade } from './types';

let cachedRoot: string | null = null;
let cachedCatalog: ReturnType<typeof createTaskCatalog> | null = null;

function isDirectory(dirPath: string): boolean {
  try {
    return fs.statSync(dirPath).isDirectory();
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

export function findContractDeploymentsRoot(): string {
  if (cachedRoot) return cachedRoot;

  let currentDir = process.cwd();
  const root = path.parse(currentDir).root;

  while (currentDir !== root) {
    if (hasTaskLayout(currentDir)) {
      cachedRoot = currentDir;
      return currentDir;
    }

    currentDir = path.dirname(currentDir);
  }

  // Fallback for default behavior when the tool is cloned inside the task repo root.
  cachedRoot = path.join(process.cwd(), '..');
  return cachedRoot;
}

const DEFAULT_DESCRIPTION = 'Smart contract upgrade deployment';
const MAX_STATUS_SEARCH_LINES = 20;
const DATED_TASK_ID_PATTERN = /^\d{4}-\d{2}-\d{2}-/;
const STANDBY_TASK_ID_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

type TaskLifecycle = 'active' | 'standby';

const TASK_LIFECYCLES: ReadonlyArray<{ lifecycle: TaskLifecycle; idPattern: RegExp }> = [
  { lifecycle: 'active', idPattern: DATED_TASK_ID_PATTERN },
  { lifecycle: 'standby', idPattern: STANDBY_TASK_ID_PATTERN },
];

function taskLifecycle(taskId: string): TaskLifecycle {
  return DATED_TASK_ID_PATTERN.test(taskId) ? 'active' : 'standby';
}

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

function assertValidId(id: string): void {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) {
    throw new TaskCatalogError('invalid-id', `Invalid Task id or network: ${id}`);
  }
}

function taskDirs(root: string, taskId: string, network: string) {
  const evmDir = path.join(root, 'active', 'evm');
  const taskDir = path.join(root, taskLifecycle(taskId), 'evm', 'tasks', taskId);
  return {
    evmDir,
    taskDir,
    signaturesDir: path.join(taskDir, 'signatures', network),
    taskOriginDir: path.join(taskDir, 'config', network),
  };
}

function resolveExistingAncestor(dir: string): string {
  try {
    return fs.realpathSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) {
      const realParent = resolveExistingAncestor(path.dirname(dir));
      return resolveExistingAncestor(path.resolve(realParent, fs.readlinkSync(dir)));
    }
    const parent = path.dirname(dir);
    if (parent === dir) throw error;
    return path.join(resolveExistingAncestor(parent), path.basename(dir));
  }
}

function assertInsideRoot(root: string, dir: string): void {
  const relative = path.relative(root, dir);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new TaskCatalogError('outside-root', `Task path is outside the catalog root: ${dir}`);
  }
}

function assertContainedPath(root: string, realRoot: string, filePath: string): void {
  assertInsideRoot(root, path.resolve(filePath));
  assertInsideRoot(realRoot, resolveExistingAncestor(filePath));
}

function isListingPathInsideRoot(root: string, realRoot: string, filePath: string): boolean {
  try {
    assertContainedPath(root, realRoot, filePath);
    return true;
  } catch (error) {
    if (error instanceof TaskCatalogError && error.kind === 'outside-root') {
      console.warn('Skipping Task catalog path outside root', { path: filePath });
    }
    return false;
  }
}

function isValidProfileEntry(
  entry: fs.Dirent,
  validationsDir: string,
  root: string,
  realRoot: string
): boolean {
  if (!entry.name.endsWith('.json')) return false;
  if (entry.isFile()) return true;
  if (!entry.isSymbolicLink()) return false;
  const profilePath = path.join(validationsDir, entry.name);
  if (!isListingPathInsideRoot(root, realRoot, profilePath)) return false;
  try {
    return fs.statSync(profilePath).isFile();
  } catch {
    return false;
  }
}

function hasValidationProfile(validationsDir: string, root: string, realRoot: string): boolean {
  try {
    return fs
      .readdirSync(validationsDir, { withFileTypes: true })
      .some(entry => isValidProfileEntry(entry, validationsDir, root, realRoot));
  } catch {
    return false;
  }
}

export function createTaskCatalog(root: string) {
  root = path.resolve(root);
  const checkedTaskDirs = (taskId: string, network: string) => {
    assertValidId(taskId);
    assertValidId(network);
    const dirs = taskDirs(root, taskId, network);
    const realRoot = resolveExistingAncestor(root);
    for (const dir of Object.values(dirs)) {
      assertContainedPath(root, realRoot, dir);
    }
    return dirs;
  };
  return {
    root,
    listTasks: (network: NetworkType) => listTasks(root, network),
    listProfiles: (taskId: string, network: string) => {
      const { taskOriginDir } = checkedTaskDirs(taskId, network);
      const validationsDir = path.join(taskOriginDir, 'validations');
      const realRoot = resolveExistingAncestor(root);
      assertContainedPath(root, realRoot, validationsDir);
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(validationsDir, { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new TaskCatalogError(
            'not-found',
            `Validations directory does not exist: ${validationsDir}`
          );
        }
        throw error;
      }
      return entries
        .filter(entry => isValidProfileEntry(entry, validationsDir, root, realRoot))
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
      assertValidId(taskId);
      assertValidId(network);
      assertValidId(name);
      const { taskOriginDir } = taskDirs(root, taskId, network);
      const profilePath = path.join(taskOriginDir, 'validations', `${name}.json`);
      assertContainedPath(root, resolveExistingAncestor(root), profilePath);
      let content: string;
      try {
        content = fs.readFileSync(profilePath, 'utf-8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new TaskCatalogError('not-found', `Validation profile not found: ${profilePath}`);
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
  const slug = folderName.replace(DATED_TASK_ID_PATTERN, '');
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

function deriveDateFromFolder(folderName: string): string {
  const match = folderName.match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : folderName;
}

function getUpgradeOption(
  contractDeploymentsPath: string,
  taskId: string,
  network: NetworkType,
  realRoot: string
): Upgrade | undefined {
  const {
    evmDir: evmPath,
    taskDir: taskPath,
    taskOriginDir: networkConfigPath,
  } = taskDirs(contractDeploymentsPath, taskId, network);
  const validationsPath = path.join(networkConfigPath, 'validations');
  if (
    ![taskPath, networkConfigPath, validationsPath].every(dir =>
      isListingPathInsideRoot(contractDeploymentsPath, realRoot, dir)
    )
  ) {
    return undefined;
  }

  if (!fs.existsSync(validationsPath) || !fs.statSync(validationsPath).isDirectory()) {
    return undefined;
  }

  if (
    taskLifecycle(taskId) === 'standby' &&
    !hasValidationProfile(validationsPath, contractDeploymentsPath, realRoot)
  ) {
    return undefined;
  }

  const baseInfo: Upgrade = {
    id: taskId,
    name: formatUpgradeName(taskId),
    description: '',
    date: deriveDateFromFolder(taskId),
    network,
  };

  const readmePath = [
    path.join(networkConfigPath, 'README.md'),
    path.join(taskPath, 'README.md'),
    path.join(evmPath, 'README.md'),
  ].find(
    filePath =>
      isListingPathInsideRoot(contractDeploymentsPath, realRoot, filePath) &&
      fs.existsSync(filePath) &&
      fs.statSync(filePath).isFile()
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
  const realRoot = resolveExistingAncestor(contractDeploymentsPath);

  const taskIds = TASK_LIFECYCLES.flatMap(({ lifecycle, idPattern }) => {
    const tasksPath = path.join(contractDeploymentsPath, lifecycle, 'evm', 'tasks');
    if (!isListingPathInsideRoot(contractDeploymentsPath, realRoot, tasksPath)) return [];
    if (!isDirectory(tasksPath)) return [];

    try {
      return fs
        .readdirSync(tasksPath, { withFileTypes: true })
        .filter(dirent => dirent.isDirectory() && idPattern.test(dirent.name))
        .map(dirent => dirent.name);
    } catch (error) {
      console.error(`Error reading ${lifecycle} task folders for ${network}:`, error);
      return [];
    }
  });

  return taskIds
    .map(taskId => getUpgradeOption(contractDeploymentsPath, taskId, network, realRoot))
    .filter((option): option is Upgrade => option !== undefined)
    .sort((a, b) => b.id.localeCompare(a.id));
}
