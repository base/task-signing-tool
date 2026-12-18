import { execFileSync } from 'child_process';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import {
  createTaskCatalog,
  defaultTaskCatalog,
  findContractDeploymentsRootFrom,
  resetContractDeploymentsRootCacheForTests,
  TaskCatalogError,
} from '../task-catalog';
import { NetworkType, TaskStatus } from '../types';

let originalCwd: string;
let tempDir: string;
const ACTIVE_TASK_ID = '2025-06-04-task';

beforeEach(async () => {
  originalCwd = process.cwd();
  resetContractDeploymentsRootCacheForTests();
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'deployments-'));
});

afterEach(async () => {
  process.chdir(originalCwd);
  resetContractDeploymentsRootCacheForTests();
  await fs.rm(tempDir, { recursive: true, force: true });
});

it('discovers the default root from cwd and caches the catalog across cwd changes', async () => {
  const toolDir = path.join(tempDir, 'tools', 'signing');
  await fs.mkdir(path.join(tempDir, 'active', 'evm', 'tasks'), { recursive: true });
  await fs.mkdir(toolDir, { recursive: true });
  process.chdir(toolDir);
  const catalog = defaultTaskCatalog();
  expect(await fs.realpath(catalog.root)).toBe(await fs.realpath(tempDir));
  process.chdir(originalCwd);
  expect(defaultTaskCatalog()).toBe(catalog);
});

it('finds the contract-deployments root from a starting dir only when active/evm/tasks exists', async () => {
  const evmDir = path.join(tempDir, 'active', 'evm');
  await fs.mkdir(evmDir, { recursive: true });
  expect(findContractDeploymentsRootFrom(evmDir)).toBeNull();

  await fs.mkdir(path.join(evmDir, 'tasks'), { recursive: true });
  expect(findContractDeploymentsRootFrom(evmDir)).toBe(path.resolve(tempDir));
  expect(findContractDeploymentsRootFrom(path.join(tempDir, 'standby', 'evm'))).toBe(
    path.resolve(tempDir)
  );
});

describe('loadProfile', () => {
  const profile = {
    cmd: 'forge script Test',
    ledgerId: 7,
    rpcUrl: 'http://localhost:8545',
    expectedDomainAndMessageHashes: {
      address: '0x0000000000000000000000000000000000000001',
      domainHash: '0x' + 'a'.repeat(64),
      messageHash: '0x' + 'b'.repeat(64),
    },
    stateOverrides: [],
    stateChanges: [],
    skipTaskOriginValidation: true,
  };
  let profilePath: string;

  beforeEach(async () => {
    profilePath = path.join(
      tempDir,
      `active/evm/tasks/${ACTIVE_TASK_ID}/config/mainnet/validations/signer.json`
    );
    await fs.mkdir(path.dirname(profilePath), { recursive: true });
  });

  it('reports a missing Validation profile as not-found', () => {
    const call = () => createTaskCatalog(tempDir).loadProfile(ACTIVE_TASK_ID, 'mainnet', 'missing');
    expect(call).toThrow(TaskCatalogError);
    expect(call).toThrow(expect.objectContaining({ kind: 'not-found' }));
    expect(call).toThrow(
      `Validation profile not found: active/evm/tasks/${ACTIVE_TASK_ID}/config/mainnet/validations/missing.json`
    );
    expect(call).not.toThrow(tempDir);
  });

  it('rethrows non-ENOENT profile read errors without wrapping them in TaskCatalogError', async () => {
    const validationsPath = path.dirname(profilePath);
    await fs.rm(validationsPath, { recursive: true, force: true });
    await fs.writeFile(validationsPath, 'not-a-directory');
    const call = () => createTaskCatalog(tempDir).loadProfile(ACTIVE_TASK_ID, 'mainnet', 'signer');
    expect(call).toThrow(expect.objectContaining({ code: 'ENOTDIR' }));
    expect(call).not.toThrow(TaskCatalogError);
  });

  it.each([
    ['malformed JSON', '{', 'Invalid JSON:'],
    ['schema-invalid JSON', '{}', 'ledgerId:'],
  ])(
    'reports %s as invalid-profile with the validation summary',
    async (_label, content, detail) => {
      await fs.writeFile(profilePath, content);
      const call = () =>
        createTaskCatalog(tempDir).loadProfile(ACTIVE_TASK_ID, 'mainnet', 'signer');
      expect(call).toThrow(TaskCatalogError);
      expect(call).toThrow(expect.objectContaining({ kind: 'invalid-profile' }));
      expect(call).toThrow('Configuration has errors');
      expect(call).toThrow('Errors (');
      expect(call).toThrow(detail);
    }
  );

  it.each(['taskId', 'network', 'name'])('rejects an invalid profile %s', field => {
    const call = () =>
      createTaskCatalog(tempDir).loadProfile(
        field === 'taskId' ? '../task' : ACTIVE_TASK_ID,
        field === 'network' ? '../mainnet' : 'mainnet',
        field === 'name' ? '../signer' : 'signer'
      );
    expect(call).toThrow(TaskCatalogError);
    expect(call).toThrow(expect.objectContaining({ kind: 'invalid-id' }));
  });

  it('rejects a Validation profile symlinked outside the root', async () => {
    const root = path.join(tempDir, 'root');
    const link = path.join(
      root,
      `active/evm/tasks/${ACTIVE_TASK_ID}/config/mainnet/validations/signer.json`
    );
    await fs.mkdir(path.dirname(link), { recursive: true });
    await fs.writeFile(path.join(tempDir, 'outside.json'), JSON.stringify(profile));
    await fs.symlink(path.join(tempDir, 'outside.json'), link);
    const call = () => createTaskCatalog(root).loadProfile(ACTIVE_TASK_ID, 'mainnet', 'signer');
    expect(call).toThrow(TaskCatalogError);
    expect(call).toThrow(expect.objectContaining({ kind: 'outside-root' }));
  });

  it('rejects a Validation profile symlinked to a file inside the root', async () => {
    await fs.writeFile(path.join(tempDir, 'shared.json'), JSON.stringify(profile));
    await fs.symlink(
      path.relative(path.dirname(profilePath), path.join(tempDir, 'shared.json')),
      profilePath
    );
    const call = () => createTaskCatalog(tempDir).loadProfile(ACTIVE_TASK_ID, 'mainnet', 'signer');
    expect(call).toThrow(TaskCatalogError);
    expect(call).toThrow(expect.objectContaining({ kind: 'outside-root' }));
  });

  it.each([
    `active/evm/tasks/${ACTIVE_TASK_ID}/config`,
    `active/evm/tasks/${ACTIVE_TASK_ID}/config/mainnet`,
    `active/evm/tasks/${ACTIVE_TASK_ID}/config/mainnet/validations`,
  ])('rejects an internal symlink at %s when loading a Validation profile', async relativePath => {
    const root = path.join(tempDir, 'root');
    const shared = path.join(root, 'shared');
    const link = path.join(root, relativePath);
    const tail = path.relative(
      relativePath,
      `active/evm/tasks/${ACTIVE_TASK_ID}/config/mainnet/validations/signer.json`
    );
    const targetFile = path.join(shared, tail);
    await fs.mkdir(path.dirname(targetFile), { recursive: true });
    await fs.writeFile(targetFile, JSON.stringify(profile));
    await fs.mkdir(path.dirname(link), { recursive: true });
    await fs.symlink(shared, link);

    const call = () => createTaskCatalog(root).loadProfile(ACTIVE_TASK_ID, 'mainnet', 'signer');
    expect(call).toThrow(TaskCatalogError);
    expect(call).toThrow(expect.objectContaining({ kind: 'outside-root' }));
  });

  it('rejects a looping symlink as outside-root instead of throwing ELOOP', async () => {
    const root = path.join(tempDir, 'root');
    const loopPath = path.join(root, `active/evm/tasks/${ACTIVE_TASK_ID}/config`);
    await fs.mkdir(path.dirname(loopPath), { recursive: true });
    await fs.symlink(loopPath, loopPath);

    const call = () => createTaskCatalog(root).loadProfile(ACTIVE_TASK_ID, 'mainnet', 'signer');
    expect(call).toThrow(TaskCatalogError);
    expect(call).toThrow(expect.objectContaining({ kind: 'outside-root' }));
  });

  it('loads a regular Validation profile through a symlinked catalog root', async () => {
    const root = path.join(tempDir, 'root');
    const alias = path.join(tempDir, 'alias');
    const regularProfile = path.join(
      root,
      `active/evm/tasks/${ACTIVE_TASK_ID}/config/mainnet/validations/signer.json`
    );
    await fs.mkdir(path.dirname(regularProfile), { recursive: true });
    await fs.writeFile(regularProfile, JSON.stringify(profile));
    await fs.symlink(root, alias);

    expect(createTaskCatalog(alias).loadProfile(ACTIVE_TASK_ID, 'mainnet', 'signer')).toEqual(
      profile
    );
  });

  it('loads the parsed Validation profile from the Task layout', async () => {
    await fs.writeFile(profilePath, JSON.stringify({ ...profile, ignored: true }));
    const catalog = createTaskCatalog(tempDir);
    expect(catalog.loadProfile(ACTIVE_TASK_ID, 'mainnet', 'signer')).toEqual(profile);
  });

  it('rejects a directory named as a Validation profile with invalid-profile', async () => {
    await fs.mkdir(profilePath);
    const call = () => createTaskCatalog(tempDir).loadProfile(ACTIVE_TASK_ID, 'mainnet', 'signer');
    expect(call).toThrow(TaskCatalogError);
    expect(call).toThrow(expect.objectContaining({ kind: 'invalid-profile' }));
    expect(call).toThrow(
      `Validation profile is not a regular file: active/evm/tasks/${ACTIVE_TASK_ID}/config/mainnet/validations/signer.json`
    );
    expect(call).not.toThrow(tempDir);
  });

  it('rejects a FIFO named as a Validation profile without blocking', () => {
    if (process.platform === 'win32') return;
    execFileSync('mkfifo', [profilePath]);
    const call = () => createTaskCatalog(tempDir).loadProfile(ACTIVE_TASK_ID, 'mainnet', 'signer');
    expect(call).toThrow(TaskCatalogError);
    expect(call).toThrow(expect.objectContaining({ kind: 'invalid-profile' }));
  });

  it('loads a standby Validation profile from standby/evm/tasks', async () => {
    const standbyProfilePath = path.join(
      tempDir,
      'standby/evm/tasks/delay-upgrade-activation/config/mainnet/validations/base-signer.json'
    );
    await fs.mkdir(path.dirname(standbyProfilePath), { recursive: true });
    await fs.writeFile(standbyProfilePath, JSON.stringify(profile));
    expect(
      createTaskCatalog(tempDir).loadProfile('delay-upgrade-activation', 'mainnet', 'base-signer')
    ).toEqual(profile);
  });

  it.each(['Bad_Standby_Name', '2025-06-04', '2025-06-04-', '_foo', 'foo--bar', '123-foo'])(
    'rejects malformed taskId %j as invalid-id',
    badTaskId => {
      const call = () => createTaskCatalog(tempDir).loadProfile(badTaskId, 'mainnet', 'signer');
      expect(call).toThrow(TaskCatalogError);
      expect(call).toThrow(expect.objectContaining({ kind: 'invalid-id' }));
    }
  );
});

describe('taskDirs', () => {
  it('rejects a missing Task folder with not-found', () => {
    const call = () => createTaskCatalog(tempDir).taskDirs('missing-task', 'mainnet');
    expect(call).toThrow(TaskCatalogError);
    expect(call).toThrow(expect.objectContaining({ kind: 'not-found' }));
  });

  it('rejects a dangling task symlink targeting a missing path outside the root', async () => {
    const root = path.join(tempDir, 'root');
    const tasks = path.join(root, 'active', 'evm', 'tasks');
    await fs.mkdir(tasks, { recursive: true });
    await fs.symlink(path.join(tempDir, 'missing-outside'), path.join(tasks, ACTIVE_TASK_ID));
    expect(() => createTaskCatalog(root).taskDirs(ACTIVE_TASK_ID, 'mainnet')).toThrow(
      expect.objectContaining({ kind: 'outside-root' })
    );
  });

  it('resolves a dangling relative symlink against its real parent', async () => {
    const root = path.join(tempDir, 'root');
    const taskDir = path.join(root, 'active', 'evm', 'tasks', ACTIVE_TASK_ID);
    await fs.mkdir(taskDir, { recursive: true });
    await fs.mkdir(path.join(root, 's'));
    await fs.symlink('../../../../s', path.join(taskDir, 'signatures'));
    await fs.symlink('../../out/z', path.join(root, 's', 'mainnet'));
    expect(() => createTaskCatalog(root).taskDirs(ACTIVE_TASK_ID, 'mainnet')).toThrow(
      expect.objectContaining({ kind: 'outside-root' })
    );
  });

  it('returns lexical paths through a symlinked catalog root', async () => {
    const root = path.join(tempDir, 'root');
    const alias = path.join(tempDir, 'alias');
    const taskDir = path.join(root, 'active', 'evm', 'tasks', ACTIVE_TASK_ID);
    await fs.mkdir(taskDir, { recursive: true });
    await fs.symlink(root, alias);
    expect(createTaskCatalog(alias).taskDirs(ACTIVE_TASK_ID, 'mainnet')).toEqual({
      evmDir: `${alias}/active/evm`,
      taskDir: `${alias}/active/evm/tasks/${ACTIVE_TASK_ID}`,
      signaturesDir: `${alias}/active/evm/tasks/${ACTIVE_TASK_ID}/signatures/mainnet`,
      taskOriginDir: `${alias}/active/evm/tasks/${ACTIVE_TASK_ID}/config/mainnet`,
    });
  });

  it.each([
    'active/evm',
    `active/evm/tasks/${ACTIVE_TASK_ID}`,
    `active/evm/tasks/${ACTIVE_TASK_ID}/signatures`,
    `active/evm/tasks/${ACTIVE_TASK_ID}/signatures/mainnet`,
    `active/evm/tasks/${ACTIVE_TASK_ID}/config`,
    `active/evm/tasks/${ACTIVE_TASK_ID}/config/mainnet`,
  ])('rejects an internal symlink inside the catalog root at %s', async relativePath => {
    const root = path.join(tempDir, 'root');
    const shared = path.join(root, 'shared');
    const link = path.join(root, relativePath);
    await fs.mkdir(shared, { recursive: true });
    await fs.mkdir(path.dirname(link), { recursive: true });
    await fs.symlink(shared, link);
    const call = () => createTaskCatalog(root).taskDirs(ACTIVE_TASK_ID, 'mainnet');
    expect(call).toThrow(TaskCatalogError);
    expect(call).toThrow(expect.objectContaining({ kind: 'outside-root' }));
  });

  it('rejects a looping symlink in taskDirs as outside-root', async () => {
    const root = path.join(tempDir, 'root');
    const loopLink = path.join(root, 'active', 'evm', 'tasks', ACTIVE_TASK_ID);
    await fs.mkdir(path.dirname(loopLink), { recursive: true });
    await fs.symlink(loopLink, loopLink);
    const call = () => createTaskCatalog(root).taskDirs(ACTIVE_TASK_ID, 'mainnet');
    expect(call).toThrow(TaskCatalogError);
    expect(call).toThrow(expect.objectContaining({ kind: 'outside-root' }));
  });

  it.each([
    'active/evm',
    `active/evm/tasks/${ACTIVE_TASK_ID}`,
    `active/evm/tasks/${ACTIVE_TASK_ID}/signatures`,
    `active/evm/tasks/${ACTIVE_TASK_ID}/config/mainnet`,
  ])('rejects a symlink escaping the root at %s', async relativePath => {
    const root = path.join(tempDir, 'catalog');
    const outside = path.join(tempDir, 'catalog-outside');
    const link = path.join(root, relativePath);
    await fs.mkdir(outside, { recursive: true });
    await fs.mkdir(path.dirname(link), { recursive: true });
    await fs.symlink(outside, link);
    const call = () => createTaskCatalog(root).taskDirs(ACTIVE_TASK_ID, 'mainnet');
    expect(call).toThrow(TaskCatalogError);
    expect(call).toThrow(expect.objectContaining({ kind: 'outside-root' }));
  });

  describe.each(['../x', 'a/b', '', '.', 'a\\b', 'space here'])('invalid id %j', invalid => {
    it.each(['taskId', 'network'])('rejects invalid %s', field => {
      const taskId = field === 'taskId' ? invalid : 'valid-task';
      const network = field === 'network' ? invalid : 'mainnet';
      const call = () => createTaskCatalog(tempDir).taskDirs(taskId, network);
      expect(call).toThrow(TaskCatalogError);
      expect(call).toThrow(expect.objectContaining({ kind: 'invalid-id' }));
    });
  });

  it('returns the Task layout without requiring network directories to exist', async () => {
    await fs.mkdir(path.join(tempDir, 'active', 'evm', 'tasks', '2025-06-04-upgrade_foo'), {
      recursive: true,
    });
    const catalog = createTaskCatalog(tempDir);
    expect(catalog.root).toBe(tempDir);
    expect(catalog.taskDirs('2025-06-04-upgrade_foo', 'mainnet')).toEqual({
      evmDir: `${tempDir}/active/evm`,
      taskDir: `${tempDir}/active/evm/tasks/2025-06-04-upgrade_foo`,
      signaturesDir: `${tempDir}/active/evm/tasks/2025-06-04-upgrade_foo/signatures/mainnet`,
      taskOriginDir: `${tempDir}/active/evm/tasks/2025-06-04-upgrade_foo/config/mainnet`,
    });
  });

  it('resolves standby tasks under standby/evm/tasks while retaining the shared active/evm project', async () => {
    await fs.mkdir(path.join(tempDir, 'standby', 'evm', 'tasks', 'delay-upgrade-activation'), {
      recursive: true,
    });
    const catalog = createTaskCatalog(tempDir);
    expect(catalog.taskDirs('delay-upgrade-activation', 'mainnet')).toEqual({
      evmDir: `${tempDir}/active/evm`,
      taskDir: `${tempDir}/standby/evm/tasks/delay-upgrade-activation`,
      signaturesDir: `${tempDir}/standby/evm/tasks/delay-upgrade-activation/signatures/mainnet`,
      taskOriginDir: `${tempDir}/standby/evm/tasks/delay-upgrade-activation/config/mainnet`,
    });
  });

  it('does not resolve a dateless directory inside active/evm/tasks as a standby task', async () => {
    await fs.mkdir(path.join(tempDir, 'active', 'evm', 'tasks', 'dateless-not-active'), {
      recursive: true,
    });
    const call = () => createTaskCatalog(tempDir).taskDirs('dateless-not-active', 'mainnet');
    expect(call).toThrow(TaskCatalogError);
    expect(call).toThrow(expect.objectContaining({ kind: 'not-found' }));
  });

  it.each(['Bad_Standby_Name', '2025-06-04', '2025-06-04-', '_foo', 'foo--bar', '123-foo'])(
    'rejects malformed taskId %j before probing disk',
    badTaskId => {
      const call = () => createTaskCatalog(tempDir).taskDirs(badTaskId, 'mainnet');
      expect(call).toThrow(TaskCatalogError);
      expect(call).toThrow(expect.objectContaining({ kind: 'invalid-id' }));
    }
  );

  it.each(['internal', 'escaping'])('rejects an %s symlink inside a standby task', async kind => {
    const root = path.join(tempDir, 'catalog');
    const target = kind === 'internal' ? path.join(root, 'shared') : path.join(tempDir, 'outside');
    const link = path.join(root, 'standby', 'evm', 'tasks', 'delay-upgrade-activation');
    await fs.mkdir(target, { recursive: true });
    await fs.mkdir(path.dirname(link), { recursive: true });
    await fs.symlink(target, link);
    const call = () => createTaskCatalog(root).taskDirs('delay-upgrade-activation', 'mainnet');
    expect(call).toThrow(TaskCatalogError);
    expect(call).toThrow(expect.objectContaining({ kind: 'outside-root' }));
  });
});

describe('listProfiles', () => {
  it('omits an in-root symlinked Validation profile', async () => {
    const validations = path.join(
      tempDir,
      `active/evm/tasks/${ACTIVE_TASK_ID}/config/mainnet/validations`
    );
    await fs.mkdir(validations, { recursive: true });
    await fs.writeFile(path.join(validations, 'regular.json'), '{}');
    const shared = path.join(tempDir, 'shared.json');
    await fs.writeFile(shared, '{}');
    await fs.symlink(path.relative(validations, shared), path.join(validations, 'signer.json'));

    expect(createTaskCatalog(tempDir).listProfiles(ACTIVE_TASK_ID, 'mainnet')).toEqual([
      { name: 'regular', displayName: 'Regular' },
    ]);
  });

  it.each(['in-root', 'escaping', 'broken', 'directory'])(
    'omits %s profile symlinks without dropping other profiles',
    async kind => {
      const root = path.join(tempDir, 'root');
      const validations = path.join(
        root,
        `active/evm/tasks/${ACTIVE_TASK_ID}/config/mainnet/validations`
      );
      await fs.mkdir(validations, { recursive: true });
      await fs.writeFile(path.join(validations, 'regular.json'), '{}');

      const target =
        kind === 'escaping' ? path.join(tempDir, 'outside.json') : path.join(root, kind);
      if (kind === 'directory') {
        await fs.mkdir(target);
      } else if (kind === 'escaping' || kind === 'in-root') {
        await fs.writeFile(target, '{}');
      }
      await fs.symlink(target, path.join(validations, 'bad-profile.json'));

      expect(createTaskCatalog(root).listProfiles(ACTIVE_TASK_ID, 'mainnet')).toEqual([
        { name: 'regular', displayName: 'Regular' },
      ]);
    }
  );

  it('propagates other filesystem errors unchanged', async () => {
    const validations = path.join(
      tempDir,
      'active',
      'evm',
      'tasks',
      ACTIVE_TASK_ID,
      'config',
      'mainnet',
      'validations'
    );
    await fs.mkdir(path.dirname(validations), { recursive: true });
    await fs.writeFile(validations, 'not a directory');

    const call = () => createTaskCatalog(tempDir).listProfiles(ACTIVE_TASK_ID, 'mainnet');
    expect(call).not.toThrow(TaskCatalogError);
    expect(call).toThrow(expect.objectContaining({ code: 'ENOTDIR' }));
  });

  it.each([false, true])(
    'reports not-found for missing validations (Task exists: %s)',
    async taskExists => {
      if (taskExists) {
        await fs.mkdir(path.join(tempDir, 'active', 'evm', 'tasks', ACTIVE_TASK_ID), {
          recursive: true,
        });
      }
      const call = () => createTaskCatalog(tempDir).listProfiles(ACTIVE_TASK_ID, 'mainnet');
      expect(call).toThrow(TaskCatalogError);
      expect(call).toThrow(expect.objectContaining({ kind: 'not-found' }));
      expect(call).toThrow(
        `Validations directory does not exist: active/evm/tasks/${ACTIVE_TASK_ID}/config/mainnet/validations`
      );
      expect(call).not.toThrow(tempDir);
    }
  );

  it.each([
    'active/evm',
    `active/evm/tasks/${ACTIVE_TASK_ID}`,
    `active/evm/tasks/${ACTIVE_TASK_ID}/signatures/mainnet`,
    `active/evm/tasks/${ACTIVE_TASK_ID}/config/mainnet`,
    `active/evm/tasks/${ACTIVE_TASK_ID}/config/mainnet/validations`,
  ])('rejects an escaping profile listing path at %s', async relativePath => {
    const root = path.join(tempDir, 'root');
    const outside = path.join(tempDir, 'outside');
    const link = path.join(root, relativePath);
    await fs.mkdir(outside);
    await fs.mkdir(path.dirname(link), { recursive: true });
    await fs.symlink(outside, link);
    const call = () => createTaskCatalog(root).listProfiles(ACTIVE_TASK_ID, 'mainnet');
    expect(call).toThrow(TaskCatalogError);
    expect(call).toThrow(expect.objectContaining({ kind: 'outside-root' }));
  });

  it.each([
    ['../task', 'mainnet'],
    [ACTIVE_TASK_ID, '../network'],
    ['', 'mainnet'],
    [ACTIVE_TASK_ID, ''],
  ])('rejects invalid Task id or network (%j, %j)', (taskId, network) => {
    const call = () => createTaskCatalog(tempDir).listProfiles(taskId, network);
    expect(call).toThrow(TaskCatalogError);
    expect(call).toThrow(expect.objectContaining({ kind: 'invalid-id' }));
  });

  it('lists only JSON files sorted by name with display names, including malformed profiles', async () => {
    const validations = path.join(
      tempDir,
      'active',
      'evm',
      'tasks',
      ACTIVE_TASK_ID,
      'config',
      'mainnet',
      'validations'
    );
    await fs.mkdir(validations, { recursive: true });
    await fs.writeFile(path.join(validations, 'z-last.json'), '{"ledgerId": 99}');
    await fs.writeFile(path.join(validations, 'a-first.json'), 'not valid JSON');
    await fs.writeFile(path.join(validations, 'README.md'), 'ignore me');
    await fs.writeFile(path.join(validations, 'other.JSON'), '{}');
    await fs.mkdir(path.join(validations, 'directory.json'));

    const catalog = createTaskCatalog(tempDir);
    expect(catalog.listProfiles(ACTIVE_TASK_ID, 'mainnet')).toEqual([
      { name: 'a-first', displayName: 'A First' },
      { name: 'z-last', displayName: 'Z Last' },
    ]);
  });

  it('lists validation profiles from a standby invocation', async () => {
    const validations = path.join(
      tempDir,
      'standby/evm/tasks/update-verifier-hashes/config/mainnet/validations'
    );
    await fs.mkdir(validations, { recursive: true });
    await fs.writeFile(path.join(validations, 'security-council-signer.json'), '{}');
    await fs.writeFile(path.join(validations, 'base-signer.json'), '{}');

    expect(createTaskCatalog(tempDir).listProfiles('update-verifier-hashes', 'mainnet')).toEqual([
      { name: 'base-signer', displayName: 'Base Signer' },
      { name: 'security-council-signer', displayName: 'Security Council Signer' },
    ]);
  });

  it('filters out JSON files whose profile id does not match ^[a-zA-Z0-9_-]+$', async () => {
    const validations = path.join(
      tempDir,
      `active/evm/tasks/${ACTIVE_TASK_ID}/config/mainnet/validations`
    );
    await fs.mkdir(validations, { recursive: true });
    await fs.writeFile(path.join(validations, 'valid_signer-1.json'), '{}');
    await fs.writeFile(path.join(validations, '.json'), '{}');
    await fs.writeFile(path.join(validations, 'foo.bar.json'), '{}');
    await fs.writeFile(path.join(validations, 'has space.json'), '{}');
    await fs.writeFile(path.join(validations, 'bad+id.json'), '{}');

    expect(createTaskCatalog(tempDir).listProfiles(ACTIVE_TASK_ID, 'mainnet')).toEqual([
      { name: 'valid_signer-1', displayName: 'Valid_signer 1' },
    ]);
  });
});

describe('listTasks', () => {
  it('omits a Task with a regular-file network config without dropping a ready sibling', async () => {
    await makeTask('2025-06-04-safe', 'mainnet', '# Safe\n\nStatus: READY TO SIGN');
    const config = path.join(tempDir, 'active', 'evm', 'tasks', '2025-06-05-bad', 'config');
    await fs.mkdir(config, { recursive: true });
    await fs.writeFile(path.join(config, 'mainnet'), '{}');

    expect(createTaskCatalog(tempDir).listTasks(NetworkType.Mainnet)).toEqual([
      {
        id: '2025-06-04-safe',
        name: 'Safe',
        description: 'Smart contract upgrade deployment',
        date: '2025-06-04',
        lifecycle: 'active',
        network: NetworkType.Mainnet,
        status: TaskStatus.ReadyToSign,
      },
    ]);
  });

  it.each(['network', 'Task', 'EVM'])(
    'ignores a looping %s README and uses the next usable candidate',
    async level => {
      await makeTask('2025-06-04-safe', 'mainnet');
      const evm = path.join(tempDir, 'active', 'evm');
      const task = path.join(evm, 'tasks', '2025-06-04-safe');
      const config = path.join(task, 'config', 'mainnet');
      const readmeDir = level === 'network' ? config : level === 'Task' ? task : evm;
      const readme = path.join(readmeDir, 'README.md');
      await fs.symlink(readme, readme);
      if (level !== 'EVM') {
        await fs.writeFile(
          path.join(level === 'network' ? task : evm, 'README.md'),
          '# Fallback\n\nStatus: READY TO SIGN\n\nFallback description.'
        );
      }

      expect(createTaskCatalog(tempDir).listTasks(NetworkType.Mainnet)).toEqual([
        {
          id: '2025-06-04-safe',
          name: level === 'EVM' ? 'Safe' : 'Fallback',
          description: level === 'EVM' ? '' : 'Fallback description.',
          date: '2025-06-04',
          lifecycle: 'active',
          network: NetworkType.Mainnet,
          ...(level === 'EVM' ? {} : { status: TaskStatus.ReadyToSign }),
        },
      ]);
    }
  );

  it('returns an empty list for a looping tasks root without throwing', async () => {
    const evm = path.join(tempDir, 'active', 'evm');
    await fs.mkdir(evm, { recursive: true });
    const tasks = path.join(evm, 'tasks');
    await fs.symlink(tasks, tasks);

    expect(createTaskCatalog(tempDir).listTasks(NetworkType.Mainnet)).toEqual([]);
  });

  it('returns an empty list when the EVM root escapes to an outside Task tree', async () => {
    const root = path.join(tempDir, 'catalog');
    const outside = path.join(tempDir, 'outside');
    await fs.mkdir(
      path.join(outside, 'tasks', '2025-06-04-unsafe', 'config', 'mainnet', 'validations'),
      {
        recursive: true,
      }
    );
    await fs.writeFile(
      path.join(outside, 'README.md'),
      '# External\n\nStatus: READY TO SIGN\n\nExternal description.'
    );
    await fs.mkdir(path.join(root, 'active'), { recursive: true });
    await fs.symlink(outside, path.join(root, 'active', 'evm'));

    expect(createTaskCatalog(root).listTasks(NetworkType.Mainnet)).toEqual([]);
  });

  describe.each(['../x', '', 'a/b'])('invalid network %j', network => {
    it.each([false, true])(
      'rejects the network before listing with tasks directory present: %s',
      async hasTasks => {
        if (hasTasks) {
          await fs.mkdir(path.join(tempDir, 'active', 'evm', 'tasks'), { recursive: true });
        }
        expect(() => createTaskCatalog(tempDir).listTasks(network as NetworkType)).toThrow(
          expect.objectContaining({ kind: 'invalid-id' })
        );
      }
    );
  });

  it.each(['network', 'Task', 'EVM'])(
    'ignores an escaping %s README and uses the next contained candidate',
    async level => {
      const root = path.join(tempDir, 'catalog');
      const evm = path.join(root, 'active', 'evm');
      const task = path.join(evm, 'tasks', '2025-06-04-safe');
      const config = path.join(task, 'config', 'mainnet');
      await fs.mkdir(path.join(config, 'validations'), { recursive: true });
      const outside = path.join(tempDir, 'README.md');
      await fs.writeFile(outside, '# External title\n\nStatus: EXECUTED\n\nExternal description.');
      const readmeDir = level === 'network' ? config : level === 'Task' ? task : evm;
      await fs.symlink(outside, path.join(readmeDir, 'README.md'));
      if (level !== 'EVM') {
        await fs.writeFile(
          path.join(level === 'network' ? task : evm, 'README.md'),
          '# Internal title\n\nStatus: READY TO SIGN\n\nInternal description.'
        );
      }

      expect(createTaskCatalog(root).listTasks(NetworkType.Mainnet)).toEqual([
        {
          id: '2025-06-04-safe',
          name: level === 'EVM' ? 'Safe' : 'Internal title',
          description: level === 'EVM' ? '' : 'Internal description.',
          date: '2025-06-04',
          lifecycle: 'active',
          network: NetworkType.Mainnet,
          ...(level === 'EVM' ? {} : { status: TaskStatus.ReadyToSign }),
        },
      ]);
    }
  );

  it.each(['config/mainnet', 'config/mainnet/validations'])(
    'omits a Task escaping through %s without dropping a safe sibling',
    async relativePath => {
      const root = path.join(tempDir, 'catalog');
      const tasks = path.join(root, 'active', 'evm', 'tasks');
      const unsafeTask = path.join(tasks, '2025-06-05-unsafe');
      const outside = path.join(tempDir, 'outside');
      await fs.mkdir(path.join(tasks, '2025-06-04-safe', 'config', 'mainnet', 'validations'), {
        recursive: true,
      });
      await fs.mkdir(path.join(outside, 'validations'), { recursive: true });
      await fs.writeFile(path.join(outside, 'README.md'), '# External title');
      const link = path.join(unsafeTask, relativePath);
      await fs.mkdir(path.dirname(link), { recursive: true });
      await fs.symlink(outside, link);

      expect(createTaskCatalog(root).listTasks(NetworkType.Mainnet)).toEqual([
        {
          id: '2025-06-04-safe',
          name: 'Safe',
          description: '',
          date: '2025-06-04',
          lifecycle: 'active',
          network: NetworkType.Mainnet,
        },
      ]);
    }
  );

  it('uses network, Task, then EVM README precedence', async () => {
    const id = '2025-06-04-upgrade-foo';
    await makeTask(id, 'mainnet', '# Task title\n\nStatus: EXECUTED\n\nTask description.');
    const evmDir = path.join(tempDir, 'active', 'evm');
    const taskDir = path.join(evmDir, 'tasks', id);
    const networkReadme = path.join(taskDir, 'config', 'mainnet', 'README.md');
    await fs.writeFile(path.join(evmDir, 'README.md'), '# EVM title\n\nEVM description.');
    await fs.writeFile(
      networkReadme,
      '# Network title\r\n\r\nStatus: READY TO SIGN\r\n\r\n## Description\r\n\r\nNetwork description.\r\n\r\n## Other\r\nIgnored.'
    );
    const catalog = createTaskCatalog(tempDir);
    const base = {
      id,
      date: '2025-06-04',
      lifecycle: 'active' as const,
      network: NetworkType.Mainnet,
    };
    expect(catalog.listTasks(NetworkType.Mainnet)).toEqual([
      {
        ...base,
        name: 'Network title',
        description: 'Network description.',
        status: TaskStatus.ReadyToSign,
      },
    ]);
    await fs.unlink(networkReadme);
    expect(catalog.listTasks(NetworkType.Mainnet)).toEqual([
      {
        ...base,
        name: 'Task title',
        description: 'Task description.',
        status: TaskStatus.Executed,
      },
    ]);
    await fs.unlink(path.join(taskDir, 'README.md'));
    expect(JSON.parse(JSON.stringify(catalog.listTasks(NetworkType.Mainnet)))).toEqual([
      { ...base, name: 'EVM title', description: 'EVM description.' },
    ]);
  });

  async function makeTask(id: string, network: string, readme?: string) {
    const taskDir = path.join(tempDir, 'active', 'evm', 'tasks', id);
    await fs.mkdir(path.join(taskDir, 'config', network, 'validations'), { recursive: true });
    if (readme !== undefined) {
      await fs.writeFile(path.join(taskDir, 'README.md'), readme);
    }
  }

  it('returns pending status for a task with a pending README status', async () => {
    await makeTask('2025-06-04-upgrade-foo', 'mainnet', 'Status: PENDING');

    const upgrades = createTaskCatalog(tempDir).listTasks(NetworkType.Mainnet);

    expect(upgrades).toEqual([expect.objectContaining({ status: TaskStatus.Pending })]);
  });

  it('uses the default description when the README has no descriptive text', async () => {
    await makeTask('2025-06-04-upgrade-foo', 'mainnet', '# Upgrade Foo\n\nStatus: PENDING');

    const upgrades = createTaskCatalog(tempDir).listTasks(NetworkType.Mainnet);

    expect(upgrades).toEqual([
      expect.objectContaining({ description: 'Smart contract upgrade deployment' }),
    ]);
  });

  it('returns all active task folders that have validations for the selected network', async () => {
    await makeTask('2025-06-04-upgrade-foo', 'mainnet');
    await makeTask('2025-07-12-upgrade-bar', 'mainnet');
    await makeTask('2025-07-12-upgrade-bar', 'zeronet');
    await makeTask('2025-08-01-other-network', 'zeronet');
    const fileOnly = path.join(
      tempDir,
      'active',
      'evm',
      'tasks',
      '2025-09-01-file-only',
      'config',
      'mainnet'
    );
    await fs.mkdir(fileOnly, { recursive: true });
    await fs.writeFile(path.join(fileOnly, 'validations'), '{}');

    const upgrades = createTaskCatalog(tempDir).listTasks(NetworkType.Mainnet);

    expect(upgrades).toEqual([
      {
        id: '2025-07-12-upgrade-bar',
        name: 'Upgrade Bar',
        description: '',
        date: '2025-07-12',
        lifecycle: 'active',
        network: NetworkType.Mainnet,
      },
      {
        id: '2025-06-04-upgrade-foo',
        name: 'Upgrade Foo',
        description: '',
        date: '2025-06-04',
        lifecycle: 'active',
        network: NetworkType.Mainnet,
      },
    ]);
  });

  it('does not discover old root-level network tasks', async () => {
    await fs.mkdir(path.join(tempDir, 'mainnet', '2025-06-04-upgrade-foo', 'validations'), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(tempDir, 'mainnet', '2025-06-04-upgrade-foo', 'README.md'),
      ['# Upgrade', '', 'Status: READY TO SIGN', '', '## Description', '', 'Legacy task.'].join(
        '\n'
      )
    );

    const upgrades = createTaskCatalog(tempDir).listTasks(NetworkType.Mainnet);

    expect(upgrades).toEqual([]);
  });

  it('ignores non-date-prefixed directories such as templates or archives', async () => {
    await makeTask('template', 'mainnet');
    await makeTask('2025-06-04-upgrade-foo', 'mainnet');

    const upgrades = createTaskCatalog(tempDir).listTasks(NetworkType.Mainnet);

    expect(upgrades.map(u => u.id)).toEqual(['2025-06-04-upgrade-foo']);
  });

  async function makeStandbyTask(
    id: string,
    options?: {
      network?: string;
      validationFiles?: string[];
      readme?: string;
      networkReadme?: string;
    }
  ) {
    const taskDir = path.join(tempDir, 'standby', 'evm', 'tasks', id);
    await fs.mkdir(taskDir, { recursive: true });
    if (options?.readme !== undefined) {
      await fs.writeFile(path.join(taskDir, 'README.md'), options.readme);
    }
    if (options?.network) {
      const networkDir = path.join(taskDir, 'config', options.network);
      await fs.mkdir(networkDir, { recursive: true });
      if (options.networkReadme !== undefined) {
        await fs.writeFile(path.join(networkDir, 'README.md'), options.networkReadme);
      }
      if (options.validationFiles !== undefined) {
        const validationsDir = path.join(networkDir, 'validations');
        await fs.mkdir(validationsDir, { recursive: true });
        for (const fileName of options.validationFiles) {
          await fs.writeFile(path.join(validationsDir, fileName), '{}');
        }
      }
    }
    return taskDir;
  }

  it('does not discover canonical standby operations without a regular JSON validation profile', async () => {
    for (const id of [
      'update-verifier-hashes',
      'release-directory-register',
      'release-directory-disable',
      'delay-upgrade-activation',
    ]) {
      await makeStandbyTask(id, { readme: `# ${id}\n\nStatus: READY TO SIGN\n` });
    }
    await makeStandbyTask('empty-validations', { network: 'mainnet', validationFiles: [] });
    await makeStandbyTask('non-json-only', {
      network: 'mainnet',
      validationFiles: ['README.md', 'profile.JSON'],
    });
    const dirJsonTask = await makeStandbyTask('dir-named-json', {
      network: 'mainnet',
      validationFiles: [],
    });
    await fs.mkdir(path.join(dirJsonTask, 'config/mainnet/validations/nested.json'));

    const catalog = createTaskCatalog(tempDir);
    expect(catalog.listTasks(NetworkType.Mainnet)).toEqual([]);
    expect(catalog.listTasks(NetworkType.Sepolia)).toEqual([]);
  });

  it('discovers standby invocations once JSON validations exist, ordered A-Z before active tasks', async () => {
    await makeTask('2026-10-01-active', 'mainnet');
    await makeTask('dateless-not-active', 'mainnet');
    await fs.mkdir(
      path.join(tempDir, 'archive/evm/tasks/2026-10-02-historical/config/mainnet/validations'),
      { recursive: true }
    );
    await fs.writeFile(
      path.join(
        tempDir,
        'archive/evm/tasks/2026-10-02-historical/config/mainnet/validations/base-signer.json'
      ),
      '{}'
    );
    await makeStandbyTask('2026-10-03-dated-standby', {
      network: 'mainnet',
      validationFiles: ['base-signer.json'],
    });
    await makeStandbyTask('Bad_Standby_Name', {
      network: 'mainnet',
      validationFiles: ['base-signer.json'],
    });
    await makeStandbyTask('update-verifier-hashes', {
      network: 'mainnet',
      validationFiles: ['base-signer.json'],
      networkReadme: '# Rotate Verifiers\n\nStatus: READY TO SIGN\n\nRotate verifier hashes.',
    });
    const delayTask = await makeStandbyTask('delay-upgrade-activation', {
      network: 'mainnet',
      readme: '# Canonical Delay\n\nCanonical description.',
      networkReadme: '# Delay Activation\n\nStatus: READY TO SIGN\n\nInvocation description.',
    });

    const catalog = createTaskCatalog(tempDir);
    expect(catalog.listTasks(NetworkType.Mainnet).map(task => task.id)).toEqual([
      'update-verifier-hashes',
      '2026-10-01-active',
    ]);

    const validationsDir = path.join(delayTask, 'config', 'mainnet', 'validations');
    await fs.mkdir(validationsDir);
    expect(catalog.listTasks(NetworkType.Mainnet).map(task => task.id)).toEqual([
      'update-verifier-hashes',
      '2026-10-01-active',
    ]);

    await fs.writeFile(path.join(validationsDir, 'base-signer.json'), '{}');
    const mainnetTasks = catalog.listTasks(NetworkType.Mainnet);
    expect(mainnetTasks.map(task => task.id)).toEqual([
      'delay-upgrade-activation',
      'update-verifier-hashes',
      '2026-10-01-active',
    ]);
    expect(mainnetTasks[0]).toEqual({
      id: 'delay-upgrade-activation',
      name: 'Delay Activation',
      description: 'Invocation description.',
      lifecycle: 'standby',
      network: NetworkType.Mainnet,
      status: TaskStatus.ReadyToSign,
    });
    expect(catalog.listTasks(NetworkType.Sepolia)).toEqual([]);
  });

  it('reads only config/<network>/README.md for standby invocations and never falls back to canonical or active/evm READMEs', async () => {
    await fs.mkdir(path.join(tempDir, 'active', 'evm'), { recursive: true });
    await fs.writeFile(
      path.join(tempDir, 'active', 'evm', 'README.md'),
      '# Active EVM\n\nStatus: READY TO SIGN\n\nActive EVM fallback.'
    );
    await makeStandbyTask('delay-upgrade-activation', {
      network: 'mainnet',
      validationFiles: ['base-signer.json'],
      readme: '# Canonical Template\n\nStatus: READY TO SIGN\n\nNo invocation configured.',
    });

    expect(createTaskCatalog(tempDir).listTasks(NetworkType.Mainnet)).toEqual([
      {
        id: 'delay-upgrade-activation',
        name: 'Delay Upgrade Activation',
        description: '',
        lifecycle: 'standby',
        network: NetworkType.Mainnet,
      },
    ]);
  });

  it('ignores in-root, escaping, and broken standby profile symlinks during discovery and omits symlinked standby trees', async () => {
    const root = path.join(tempDir, 'catalog');
    const outside = path.join(tempDir, 'outside');
    const shared = path.join(root, 'shared');
    await fs.mkdir(outside, { recursive: true });
    await fs.mkdir(shared, { recursive: true });
    await fs.writeFile(path.join(outside, 'profile.json'), '{}');
    await fs.writeFile(path.join(shared, 'profile.json'), '{}');
    await fs.mkdir(path.join(root, 'active/evm/tasks/2026-10-01-safe/config/mainnet/validations'), {
      recursive: true,
    });
    const badStandbyValidations = path.join(
      root,
      'standby/evm/tasks/bad-symlinks/config/mainnet/validations'
    );
    await fs.mkdir(badStandbyValidations, { recursive: true });
    await fs.symlink(
      path.join(shared, 'profile.json'),
      path.join(badStandbyValidations, 'in-root.json')
    );
    await fs.symlink(
      path.join(outside, 'profile.json'),
      path.join(badStandbyValidations, 'escaping.json')
    );
    await fs.symlink(
      path.join(root, 'missing.json'),
      path.join(badStandbyValidations, 'broken.json')
    );
    const escapingStandby = path.join(root, 'standby/evm/tasks/escaping-standby/config');
    await fs.mkdir(escapingStandby, { recursive: true });
    await fs.symlink(outside, path.join(escapingStandby, 'mainnet'));
    const internalLinkStandby = path.join(root, 'standby/evm/tasks/internal-link/config');
    await fs.mkdir(internalLinkStandby, { recursive: true });
    await fs.symlink(shared, path.join(internalLinkStandby, 'mainnet'));

    expect(
      createTaskCatalog(root)
        .listTasks(NetworkType.Mainnet)
        .map(task => task.id)
    ).toEqual(['2026-10-01-safe']);
  });
});
