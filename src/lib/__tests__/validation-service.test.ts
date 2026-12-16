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

const actualSubprocess = await import('../subprocess');
const mockRunCommand = jest.fn<typeof actualSubprocess.runCommand>();

jest.unstable_mockModule('../subprocess', () => ({
  ...actualSubprocess,
  runCommand: (...args: Parameters<typeof actualSubprocess.runCommand>) => mockRunCommand(...args),
}));

const actualTaskOrigin = await import('../task-origin-validate');
const mockVerifyTarballSignature = jest.fn(actualTaskOrigin.verifyTarballSignature);

jest.unstable_mockModule('../task-origin-validate', () => ({
  ...actualTaskOrigin,
  verifyTarballSignature: (...args: Parameters<typeof actualTaskOrigin.verifyTarballSignature>) =>
    mockVerifyTarballSignature(...args),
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
  let ValidationInProgressError: typeof import('../validation-service').ValidationInProgressError;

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
    mockRunCommand.mockResolvedValue({
      stdout: '',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      code: 0,
      signal: null,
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
    ({ validateUpgrade, ValidationInProgressError } = await import('../validation-service'));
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

  it('loads a standby validation profile on mainnet, runs make deps, and simulates inside active/evm', async () => {
    mockSimulate.mockClear();
    mockRunCommand.mockClear();
    mockVerifyTarballSignature.mockClear();
    const standbyId = 'delay-upgrade-activation';
    const standbyTaskDir = path.join(fixtureRoot, 'standby/evm/tasks', standbyId);
    const standbyProfilePath = path.join(
      standbyTaskDir,
      'config',
      NetworkType.Mainnet,
      'validations/base-signer.json'
    );
    await fs.mkdir(path.dirname(standbyProfilePath), { recursive: true });
    await fs.writeFile(
      standbyProfilePath,
      JSON.stringify({
        ...config,
        skipTaskOriginValidation: false,
        taskOriginConfig: { taskCreator: { commonName: 'standby-creator@coinbase.com' } },
      })
    );

    mockVerifyTarballSignature.mockResolvedValue(undefined);
    try {
      const result = await validateUpgrade({
        upgradeId: standbyId,
        network: NetworkType.Mainnet,
        taskConfigFileName: 'base-signer',
      });

      expect(result).toMatchObject({ ledgerId: 7 });
      expect(mockRunCommand).toHaveBeenCalledWith({
        command: 'make',
        args: ['TASK_NETWORK=mainnet', 'deps'],
        cwd: standbyTaskDir,
        timeoutMs: 20 * 60 * 1000,
        signal: undefined,
      });
      expect(mockSimulate).toHaveBeenCalledWith(
        config.rpcUrl,
        ['forge', 'script', 'Test'],
        path.join(fixtureRoot, 'active', 'evm'),
        undefined
      );
    } finally {
      mockVerifyTarballSignature.mockImplementation(actualTaskOrigin.verifyTarballSignature);
    }
  });

  it('hard-rejects skipTaskOriginValidation: true on mainnet before running make deps or simulate', async () => {
    mockSimulate.mockClear();
    mockRunCommand.mockClear();
    const mainnetProfilePath = path.join(
      fixtureRoot,
      'active/evm/tasks',
      opts.upgradeId,
      'config',
      NetworkType.Mainnet,
      'validations/signer.json'
    );
    await fs.mkdir(path.dirname(mainnetProfilePath), { recursive: true });
    await fs.writeFile(mainnetProfilePath, JSON.stringify(config));

    await expect(validateUpgrade({ ...opts, network: NetworkType.Mainnet })).rejects.toThrow(
      /skipTaskOriginValidation is not allowed on mainnet/i
    );
    expect(mockRunCommand).not.toHaveBeenCalled();
    expect(mockSimulate).not.toHaveBeenCalled();
  });

  it.each([NetworkType.Sepolia, NetworkType.Zeronet])(
    'allows skipTaskOriginValidation: true on testnet %s without a hidden field',
    async testnet => {
      mockSimulate.mockClear();
      mockRunCommand.mockClear();
      const testnetProfilePath = path.join(
        fixtureRoot,
        'active/evm/tasks',
        opts.upgradeId,
        'config',
        testnet,
        'validations/signer.json'
      );
      await fs.mkdir(path.dirname(testnetProfilePath), { recursive: true });
      await fs.writeFile(testnetProfilePath, JSON.stringify(config));

      const result = await validateUpgrade({ ...opts, network: testnet });

      expect(result.taskOriginValidation).toEqual({ enabled: false, results: [] });
      expect(mockRunCommand).toHaveBeenCalledWith({
        command: 'make',
        args: [`TASK_NETWORK=${testnet}`, 'deps'],
        cwd: path.join(fixtureRoot, 'active/evm/tasks', opts.upgradeId),
        timeoutMs: 20 * 60 * 1000,
        signal: undefined,
      });
      expect(mockSimulate).toHaveBeenCalledTimes(1);
    }
  );

  it('returns the loaded validation profile ledgerId when task origin signatures are missing', async () => {
    mockSimulate.mockClear();
    mockRunCommand.mockClear();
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
    expect(mockRunCommand).not.toHaveBeenCalled();
    expect(mockSimulate).not.toHaveBeenCalled();
  });

  it('runs state-diff simulation after all three task origin signatures pass and reuses one tarball', async () => {
    mockSimulate.mockClear();
    mockRunCommand.mockClear();
    mockVerifyTarballSignature.mockClear();
    const beforeTmp = (await fs.readdir(os.tmpdir())).filter(name =>
      name.startsWith('task-origin-')
    );
    const beforeCwdTars = (await fs.readdir(process.cwd())).filter(name => name.endsWith('.tar'));
    const signedOpts = { ...opts, upgradeId: '2026-01-01-validate-signed-pass' };
    const taskPath = path.join(fixtureRoot, 'active/evm/tasks', signedOpts.upgradeId);
    const networkConfigDir = path.join(taskPath, 'config', signedOpts.network);
    const signaturesDir = path.join(taskPath, 'signatures', signedOpts.network);
    const fixturesDir = path.join(originalCwd, '__tests__/fixtures');
    await fs.cp(path.join(fixturesDir, 'valid-task/config/chain1'), networkConfigDir, {
      recursive: true,
    });
    await fs.cp(path.join(fixturesDir, 'signatures/valid'), signaturesDir, { recursive: true });
    await fs.mkdir(path.join(networkConfigDir, 'validations'), { recursive: true });
    await fs.writeFile(
      path.join(networkConfigDir, 'validations/signer.json'),
      JSON.stringify({
        ...config,
        skipTaskOriginValidation: false,
        taskOriginConfig: { taskCreator: { commonName: 'alexis.williams.1@coinbase.com' } },
      })
    );

    mockVerifyTarballSignature.mockResolvedValue(undefined);
    const readdirSpy = jest.spyOn(fs, 'readdir');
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
      expect(result.ledgerId).toBe(7);
      expect(mockSimulate).toHaveBeenCalledTimes(1);
      expect(mockRunCommand).toHaveBeenCalledTimes(1);
      expect(mockRunCommand.mock.invocationCallOrder[0]).toBeGreaterThan(
        mockVerifyTarballSignature.mock.invocationCallOrder[2]
      );
      expect(mockSimulate.mock.invocationCallOrder[0]).toBeGreaterThan(
        mockRunCommand.mock.invocationCallOrder[0]
      );
      expect(mockVerifyTarballSignature).toHaveBeenCalledTimes(3);
      const calls = mockVerifyTarballSignature.mock.calls.map(([arg]) => arg);
      expect(calls[0].tarball).toBeInstanceOf(Buffer);
      expect(calls[1].tarball).toBe(calls[0].tarball);
      expect(calls[2].tarball).toBe(calls[0].tarball);
      expect(
        calls.map(({ role, commonName, signatureFile, allowedDir }) => ({
          role,
          commonName,
          signatureFile,
          allowedDir,
        }))
      ).toEqual([
        {
          role: 'taskCreator',
          commonName: 'alexis.williams.1@coinbase.com',
          signatureFile: path.join(signaturesDir, 'creator-signature.json'),
          allowedDir: fixtureRoot,
        },
        {
          role: 'baseFacilitator',
          commonName: 'base-facilitators',
          signatureFile: path.join(signaturesDir, 'base-facilitator-signature.json'),
          allowedDir: fixtureRoot,
        },
        {
          role: 'securityCouncilFacilitator',
          commonName: 'base-sc-facilitators',
          signatureFile: path.join(signaturesDir, 'base-sc-facilitator-signature.json'),
          allowedDir: fixtureRoot,
        },
      ]);
      expect(log).toHaveBeenCalledWith('  ✓ Task Creator signature verified');
      expect(log).toHaveBeenCalledWith('  ✓ Base Facilitator signature verified');
      expect(log).toHaveBeenCalledWith('  ✓ Security Council Facilitator signature verified');
      const rootWalks = readdirSpy.mock.calls.filter(([dir]) => dir === networkConfigDir);
      expect(rootWalks).toHaveLength(1);
    } finally {
      mockVerifyTarballSignature.mockImplementation(actualTaskOrigin.verifyTarballSignature);
      readdirSpy.mockRestore();
      log.mockRestore();
    }

    const afterTmp = (await fs.readdir(os.tmpdir())).filter(name =>
      name.startsWith('task-origin-')
    );
    const afterCwdTars = (await fs.readdir(process.cwd())).filter(name => name.endsWith('.tar'));
    expect(afterTmp).toEqual(beforeTmp);
    expect(afterCwdTars).toEqual(beforeCwdTars);
  });

  it('rejects a symlinked validation profile instead of following it', async () => {
    mockSimulate.mockClear();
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
    await fs.symlink(profilePath, path.join(networkConfigDir, 'validations/signer.json'));

    await expect(validateUpgrade(signedOpts)).rejects.toThrow(TaskCatalogError);
    await expect(validateUpgrade(signedOpts)).rejects.toMatchObject({ kind: 'outside-root' });
    expect(mockSimulate).not.toHaveBeenCalled();
  });

  it('fails closed when config/<network>/ contains a symlink outside the validation profile', async () => {
    mockSimulate.mockClear();
    mockRunCommand.mockClear();
    const symlinkOpts = { ...opts, upgradeId: '2026-01-01-symlink-in-config' };
    const networkConfigDir = path.join(
      fixtureRoot,
      'active/evm/tasks',
      symlinkOpts.upgradeId,
      'config',
      symlinkOpts.network
    );
    await fs.mkdir(path.join(networkConfigDir, 'validations'), { recursive: true });
    await fs.writeFile(
      path.join(networkConfigDir, 'validations/signer.json'),
      JSON.stringify({
        ...config,
        skipTaskOriginValidation: false,
        taskOriginConfig: { taskCreator: { commonName: 'test-creator' } },
      })
    );
    const targetFile = path.join(fixtureRoot, 'sneaky.sol');
    await fs.writeFile(targetFile, '// sneaky');
    await fs.symlink(targetFile, path.join(networkConfigDir, 'sneaky.sol'));

    const result = await validateUpgrade(symlinkOpts);

    expect(result.taskOriginValidation).toEqual({
      enabled: true,
      results: [
        {
          role: 'taskCreator',
          success: false,
          error: expect.stringMatching(/Symbolic links.*sneaky\.sol/i),
        },
        {
          role: 'baseFacilitator',
          success: false,
          error: expect.stringMatching(/Symbolic links.*sneaky\.sol/i),
        },
        {
          role: 'securityCouncilFacilitator',
          success: false,
          error: expect.stringMatching(/Symbolic links.*sneaky\.sol/i),
        },
      ],
    });
    expect(mockSimulate).not.toHaveBeenCalled();
    expect(mockRunCommand).not.toHaveBeenCalled();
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
    mockRunCommand.mockClear();
    const controller = new AbortController();
    controller.abort();

    await expect(validateUpgrade({ ...opts, signal: controller.signal })).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(mockSimulate).not.toHaveBeenCalled();
    expect(mockRunCommand).not.toHaveBeenCalled();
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

  it('forwards AbortSignal to make deps and stops before simulate on abort', async () => {
    mockSimulate.mockClear();
    mockRunCommand.mockClear();
    await fs.writeFile(configPath, JSON.stringify(config));
    const controller = new AbortController();
    const abortErr = new Error('Command "make" was aborted.');
    abortErr.name = 'AbortError';
    mockRunCommand.mockRejectedValueOnce(abortErr);

    await expect(validateUpgrade({ ...opts, signal: controller.signal })).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(mockRunCommand).toHaveBeenCalledWith(
      expect.objectContaining({ command: 'make', signal: controller.signal })
    );
    expect(mockSimulate).not.toHaveBeenCalled();
  });

  it('reports friendly errors for make deps timeout, ENOENT, and non-zero exit code', async () => {
    mockSimulate.mockClear();
    await fs.writeFile(configPath, JSON.stringify(config));

    mockRunCommand.mockRejectedValueOnce(
      new actualSubprocess.CommandTimeoutError('Command "make" timed out after 1200000ms.')
    );
    await expect(validateUpgrade(opts)).rejects.toThrow(/Dependency installation timed out/);

    const enoent = Object.assign(new Error('spawn make ENOENT'), { code: 'ENOENT' });
    mockRunCommand.mockRejectedValueOnce(
      new Error('Failed to start "make": spawn make ENOENT', { cause: enoent })
    );
    await expect(validateUpgrade(opts)).rejects.toThrow(/make command not found/);

    mockRunCommand.mockResolvedValueOnce({
      stdout: 'building...',
      stderr: 'missing target',
      stdoutTruncated: false,
      stderrTruncated: false,
      code: 2,
      signal: null,
    });
    await expect(validateUpgrade(opts)).rejects.toThrow(
      /make deps failed with exit code 2[\s\S]*missing target/
    );
    expect(mockSimulate).not.toHaveBeenCalled();
  });

  it('rejects concurrent validateUpgrade calls in the same repository and releases the lock after completion', async () => {
    mockSimulate.mockClear();
    mockRunCommand.mockClear();
    await fs.writeFile(configPath, JSON.stringify(config));
    let releaseDeps!: () => void;
    let depsStarted!: () => void;
    const startedPromise = new Promise<void>(resolve => {
      depsStarted = resolve;
    });
    mockRunCommand.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          depsStarted();
          releaseDeps = () =>
            resolve({
              stdout: '',
              stderr: '',
              stdoutTruncated: false,
              stderrTruncated: false,
              code: 0,
              signal: null,
            });
        })
    );

    const first = validateUpgrade(opts);
    await startedPromise;

    await expect(validateUpgrade(opts)).rejects.toBeInstanceOf(ValidationInProgressError);

    releaseDeps();
    await expect(first).resolves.toMatchObject({ ledgerId: 7 });
    await expect(validateUpgrade(opts)).resolves.toMatchObject({ ledgerId: 7 });
  });
});
