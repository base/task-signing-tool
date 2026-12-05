import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { NextRequest } from 'next/server';
import { POST as installDeps } from '@/app/api/install-deps/route';
import { GET as getUpgradeConfig } from '@/app/api/upgrade-config/route';
import { GET as getUpgrades } from '@/app/api/upgrades/route';
import { resetContractDeploymentsRootCacheForTests } from '@/lib/task-catalog';
import { NetworkType } from '@/lib/types';
import { validateUpgrade } from '@/lib/validation-service';

const ACTIVE_ID = '2026-10-01-active';
const STANDBY_ID = 'delay-upgrade-activation';

const VALIDATION_PROFILE = {
  cmd: "node -e require('fs').writeFileSync('from-validation-service',process.env.RECORD_STATE_DIFF);process.exit(73)",
  ledgerId: 3,
  rpcUrl: 'http://127.0.0.1:1',
  skipTaskOriginValidation: true,
  expectedDomainAndMessageHashes: {
    address: '0x0000000000000000000000000000000000001234',
    domainHash: '0x' + '11'.repeat(32),
    messageHash: '0x' + '22'.repeat(32),
  },
  stateOverrides: [],
  stateChanges: [],
};

describe('standby EVM task integration', () => {
  const originalCwd = process.cwd();
  let root: string;

  function createInvocation(
    lifecycle: 'active' | 'standby' | 'archive',
    id: string,
    validationFiles: string[] = ['base-signer.json']
  ) {
    const taskDir = path.join(root, lifecycle, 'evm', 'tasks', id);
    const configDir = path.join(taskDir, 'config', 'mainnet');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, 'README.md'), `# ${id}\n\nStatus: READY TO SIGN\n`);
    if (validationFiles.length > 0) {
      const validationsDir = path.join(configDir, 'validations');
      fs.mkdirSync(validationsDir, { recursive: true });
      for (const fileName of validationFiles) {
        fs.writeFileSync(path.join(validationsDir, fileName), JSON.stringify(VALIDATION_PROFILE));
      }
    }
    return taskDir;
  }

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'standby-integration-')));
    fs.mkdirSync(path.join(root, 'active', 'evm', 'tasks'), { recursive: true });
    process.chdir(root);
    resetContractDeploymentsRootCacheForTests();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    process.chdir(originalCwd);
    resetContractDeploymentsRootCacheForTests();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('discovers ready-to-sign standby invocations and loads their validation profiles through the APIs', async () => {
    createInvocation('active', ACTIVE_ID);
    createInvocation('standby', 'update-verifier-hashes', [
      'base-signer.json',
      'security-council-signer.json',
    ]);
    createInvocation('standby', 'release-directory-register');
    createInvocation('standby', 'release-directory-disable');
    // Canonical standby dir without an invocation and excluded active/archive dirs must not appear.
    fs.mkdirSync(path.join(root, 'standby', 'evm', 'tasks', 'delay-upgrade-activation'), {
      recursive: true,
    });
    createInvocation('active', 'dateless-not-active');
    createInvocation('archive', '2026-10-02-historical');

    const upgradesRes = getUpgrades(
      new NextRequest('http://localhost/api/upgrades?readyToSign=true')
    );
    expect(upgradesRes.status).toBe(200);
    const upgrades: Array<{ id: string }> = await upgradesRes.json();
    expect(upgrades.map(task => task.id)).toEqual([
      'update-verifier-hashes',
      'release-directory-register',
      'release-directory-disable',
      ACTIVE_ID,
    ]);

    const verifierConfigRes = await getUpgradeConfig(
      new NextRequest(
        'http://localhost/api/upgrade-config?network=mainnet&upgradeId=update-verifier-hashes'
      )
    );
    expect(verifierConfigRes.status).toBe(200);
    expect(await verifierConfigRes.json()).toEqual({
      configOptions: [
        { name: 'base-signer', displayName: 'Base Signer' },
        { name: 'security-council-signer', displayName: 'Security Council Signer' },
      ],
    });

    for (const id of ['release-directory-register', 'release-directory-disable', ACTIVE_ID]) {
      const configRes = await getUpgradeConfig(
        new NextRequest(`http://localhost/api/upgrade-config?network=mainnet&upgradeId=${id}`)
      );
      expect(configRes.status).toBe(200);
      expect(await configRes.json()).toEqual({
        configOptions: [{ name: 'base-signer', displayName: 'Base Signer' }],
      });
    }
  });

  it('runs standby validation simulation inside the shared active/evm project with RECORD_STATE_DIFF=true', async () => {
    createInvocation('standby', STANDBY_ID);

    await expect(
      validateUpgrade({
        upgradeId: STANDBY_ID,
        network: NetworkType.Mainnet,
        taskConfigFileName: 'base-signer',
      })
    ).rejects.toThrow('forge command failed with exit code 73');

    expect(
      fs.readFileSync(path.join(root, 'active', 'evm', 'from-validation-service'), 'utf8')
    ).toBe('true');
  });

  it('runs make TASK_NETWORK=<network> deps in the standby task directory and populates active/evm/lib', async () => {
    const taskDir = createInvocation('standby', STANDBY_ID);
    fs.writeFileSync(
      path.join(taskDir, 'Makefile'),
      'deps:\n\t@test "$(TASK_NETWORK)" = mainnet\n\t@mkdir -p ../../../../active/evm/lib\n\t@printf ready > config/mainnet/deps-result\n'
    );

    const response = await installDeps(
      new NextRequest('http://localhost/api/install-deps', {
        method: 'POST',
        body: JSON.stringify({ network: 'mainnet', upgradeId: STANDBY_ID }),
        headers: { 'Content-Type': 'application/json' },
      })
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true });
    expect(fs.existsSync(path.join(root, 'active', 'evm', 'lib'))).toBe(true);
    expect(fs.readFileSync(path.join(taskDir, 'config', 'mainnet', 'deps-result'), 'utf8')).toBe(
      'ready'
    );
  });
});
