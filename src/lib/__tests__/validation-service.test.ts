import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { resetContractDeploymentsRootCacheForTests, TaskCatalogError } from '../task-catalog';
import { NetworkType } from '../types';

const hashes = {
  address: '0x0000000000000000000000000000000000000001',
  domainHash: '0x' + 'a'.repeat(64),
  messageHash: '0x' + 'b'.repeat(64),
};
const config = {
  cmd: 'forge script Test',
  ledgerId: 7,
  rpcUrl: 'http://localhost:8545',
  expectedDomainAndMessageHashes: hashes,
  stateOverrides: [],
  stateChanges: [],
  skipTaskOriginValidation: true,
};

const mockSimulate = jest.fn<(...args: unknown[]) => Promise<unknown>>();

jest.unstable_mockModule('../state-diff', () => ({
  StateDiffClient: class {
    simulate(...args: unknown[]) {
      return mockSimulate(...args);
    }
  },
}));

describe('validateUpgrade', () => {
  const originalCwd = process.cwd();
  const opts = {
    upgradeId: '2026-01-01-test-upgrade',
    network: NetworkType.Sepolia,
    taskConfigFileName: 'signer',
  };
  let fixtureRoot: string;
  let configPath: string;
  let validateUpgrade: typeof import('../validation-service').validateUpgrade;

  beforeAll(async () => {
    fixtureRoot = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'validation-service-'))
    );
    mockSimulate.mockResolvedValue({
      result: {
        stateOverrides: [],
        stateChanges: [],
        expectedDomainAndMessageHashes: hashes,
      },
    });
    configPath = path.join(
      fixtureRoot,
      'active/evm/tasks',
      opts.upgradeId,
      'config',
      opts.network,
      'validations/signer.json'
    );
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    process.chdir(fixtureRoot);
    resetContractDeploymentsRootCacheForTests();
    ({ validateUpgrade } = await import('../validation-service'));
  });

  afterAll(async () => {
    process.chdir(originalCwd);
    resetContractDeploymentsRootCacheForTests();
    await fs.rm(fixtureRoot, { recursive: true, force: true });
  });

  it.each([
    ['missing', 'not-found'],
    ['malformed', 'invalid-profile'],
  ])('preserves the catalog error kind for a %s Validation profile', async (profile, kind) => {
    await fs.rm(configPath, { force: true });
    if (profile === 'malformed') await fs.writeFile(configPath, '{');

    await expect(validateUpgrade(opts)).rejects.toBeInstanceOf(TaskCatalogError);
    await expect(validateUpgrade(opts)).rejects.toMatchObject({ kind });
  });

  it('returns the loaded validation profile ledgerId after simulation', async () => {
    await fs.writeFile(configPath, JSON.stringify(config));

    const result = await validateUpgrade(opts);

    expect(result).toMatchObject({ ledgerId: 7 });
  });

  it('returns the loaded validation profile ledgerId when task origin signatures are missing', async () => {
    await fs.writeFile(
      configPath,
      JSON.stringify({
        ...config,
        skipTaskOriginValidation: false,
        taskOriginConfig: { taskCreator: { commonName: 'test-creator' } },
      })
    );

    const result = await validateUpgrade(opts);

    expect(result.taskOriginValidation).toMatchObject({
      enabled: true,
      results: [
        { role: 'taskCreator', success: false, error: expect.stringContaining('does not exist') },
        {
          role: 'baseFacilitator',
          success: false,
          error: expect.stringContaining('does not exist'),
        },
        {
          role: 'securityCouncilFacilitator',
          success: false,
          error: expect.stringContaining('does not exist'),
        },
      ],
    });
    expect(result).toMatchObject({ ledgerId: 7 });
  });

  it('verifies all task origin signatures with their role identities', async () => {
    const signedOpts = { ...opts, upgradeId: '2026-01-01-signed-upgrade' };
    const taskPath = path.join(fixtureRoot, 'active/evm/tasks', signedOpts.upgradeId);
    const networkConfigDir = path.join(taskPath, 'config', signedOpts.network);
    const fixturesDir = path.join(originalCwd, '__tests__/fixtures');
    await fs.cp(path.join(fixturesDir, 'valid-task/config/chain1'), networkConfigDir, {
      recursive: true,
    });
    await fs.cp(
      path.join(fixturesDir, 'signatures/valid'),
      path.join(taskPath, 'signatures', signedOpts.network),
      { recursive: true }
    );
    const profilePath = path.join(fixtureRoot, 'signed-profile.json');
    await fs.writeFile(
      profilePath,
      JSON.stringify({
        ...config,
        skipTaskOriginValidation: false,
        taskOriginConfig: { taskCreator: { commonName: 'alexis.williams.1@coinbase.com' } },
      })
    );
    await fs.mkdir(path.join(networkConfigDir, 'validations'));
    // Symlinks are excluded from the signed tarball; keep the profile inside the allowed root.
    await fs.symlink(profilePath, path.join(networkConfigDir, 'validations/signer.json'));

    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const result = await validateUpgrade(signedOpts);

      expect(result.taskOriginValidation).toEqual({
        enabled: true,
        results: [
          { role: 'taskCreator', success: true },
          { role: 'baseFacilitator', success: true },
          { role: 'securityCouncilFacilitator', success: true },
        ],
      });
      expect(log).toHaveBeenCalledWith('  ✓ Task Creator signature verified');
      expect(log).toHaveBeenCalledWith('  ✓ Base Facilitator signature verified');
      expect(log).toHaveBeenCalledWith('  ✓ Security Council Facilitator signature verified');
    } finally {
      log.mockRestore();
    }
  });

  it('forwards AbortSignal to simulate and propagates rejections without console.error noise', async () => {
    await fs.writeFile(configPath, JSON.stringify(config));
    const controller = new AbortController();
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockSimulate.mockRejectedValueOnce(new Error('Command "forge" was aborted.'));

    try {
      await expect(validateUpgrade({ ...opts, signal: controller.signal })).rejects.toThrow(
        /was aborted/
      );
      expect(mockSimulate).toHaveBeenLastCalledWith(
        config.rpcUrl,
        ['forge', 'script', 'Test'],
        expect.any(String),
        { signal: controller.signal }
      );
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('aborts early before loading or simulating when signal is already aborted', async () => {
    mockSimulate.mockClear();
    const controller = new AbortController();
    controller.abort();

    await expect(validateUpgrade({ ...opts, signal: controller.signal })).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(mockSimulate).not.toHaveBeenCalled();
  });

  it('parses quoted forge script arguments before passing them to simulate', async () => {
    mockSimulate.mockClear();
    await fs.writeFile(
      configPath,
      JSON.stringify({
        ...config,
        cmd: `L2_GAS_LIMIT=1000 forge script Test --sig 'run(uint256, address)' --sender 0x1234`,
      })
    );

    await validateUpgrade(opts);

    expect(mockSimulate).toHaveBeenCalledWith(
      config.rpcUrl,
      [
        'L2_GAS_LIMIT=1000',
        'forge',
        'script',
        'Test',
        '--sig',
        'run(uint256, address)',
        '--sender',
        '0x1234',
      ],
      expect.any(String),
      undefined
    );
  });

  it('rejects disallowed forge commands as an invalid profile before invoking simulate', async () => {
    mockSimulate.mockClear();
    await fs.writeFile(
      configPath,
      JSON.stringify({
        ...config,
        cmd: 'forge script Test --ffi',
      })
    );

    await expect(validateUpgrade(opts)).rejects.toMatchObject({
      name: 'TaskCatalogError',
      kind: 'invalid-profile',
      message: expect.stringMatching(/--ffi/),
    });
    expect(mockSimulate).not.toHaveBeenCalled();
  });
});
