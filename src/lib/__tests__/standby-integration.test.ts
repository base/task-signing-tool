import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { NextRequest } from 'next/server';
import { GET as getUpgradeConfig } from '@/app/api/upgrade-config/route';
import { GET as getUpgrades } from '@/app/api/upgrades/route';
import { resetContractDeploymentsRootCacheForTests } from '@/lib/task-catalog';
import { NetworkType } from '@/lib/types';
import { validateUpgrade } from '@/lib/validation-service';

const ACTIVE_ID = '2026-10-01-active';
const STANDBY_ID = 'delay-upgrade-activation';
const STANDBY_SCRIPT_REL = `../../standby/evm/tasks/${STANDBY_ID}/script/DelayUpgradeActivation.s.sol`;

function makeProfile(cmd: string) {
  return {
    cmd,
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
}

describe('standby EVM task integration', () => {
  const originalCwd = process.cwd();
  const originalPath = process.env.PATH ?? '';
  let root: string;
  let stubBinDir: string;

  function createInvocation(
    lifecycle: 'active' | 'standby' | 'archive',
    id: string,
    validationFiles: Record<string, object> = {
      'base-signer.json': makeProfile(
        `forge script --rpc-url http://127.0.0.1:1 ${STANDBY_SCRIPT_REL}:DelayUpgradeActivation --sig sign(address[]) []`
      ),
    },
    network: NetworkType = NetworkType.Mainnet
  ) {
    const taskDir = path.join(root, lifecycle, 'evm', 'tasks', id);
    const configDir = path.join(taskDir, 'config', network);
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, 'README.md'), `# ${id}\n\nStatus: READY TO SIGN\n`);
    const validationsDir = path.join(configDir, 'validations');
    fs.mkdirSync(validationsDir, { recursive: true });
    for (const [fileName, profile] of Object.entries(validationFiles)) {
      fs.writeFileSync(path.join(validationsDir, fileName), JSON.stringify(profile));
    }
    return taskDir;
  }

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'standby-integration-')));
    stubBinDir = path.join(root, '.stub-bin');
    fs.mkdirSync(path.join(root, 'active', 'evm', 'tasks'), { recursive: true });
    fs.mkdirSync(stubBinDir, { recursive: true });
    const fakeForge = path.join(stubBinDir, 'forge');
    fs.writeFileSync(
      fakeForge,
      '#!/bin/sh\nprintf "%s\n%s" "$RECORD_STATE_DIFF" "$*" > from-forge-stub\nexit 73\n',
      { mode: 0o755 }
    );
    process.env.PATH = `${stubBinDir}${path.delimiter}${originalPath}`;
    process.chdir(root);
    resetContractDeploymentsRootCacheForTests();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    process.env.PATH = originalPath;
    process.chdir(originalCwd);
    resetContractDeploymentsRootCacheForTests();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('discovers ready-to-sign standby invocations in deterministic order and loads their profiles', async () => {
    createInvocation('active', ACTIVE_ID);
    createInvocation('standby', 'update-verifier-hashes', {
      'base-signer.json': makeProfile('forge script Test'),
      'security-council-signer.json': makeProfile('forge script Test'),
    });
    createInvocation('standby', 'release-directory-register');
    createInvocation('standby', 'release-directory-disable');
    // Canonical standby operation without an invocation and excluded dirs must not appear.
    fs.mkdirSync(path.join(root, 'standby', 'evm', 'tasks', STANDBY_ID), { recursive: true });
    createInvocation('active', 'dateless-not-active');
    createInvocation('archive', '2026-10-02-historical');

    const upgradesRes = getUpgrades(
      new NextRequest('http://localhost/api/upgrades?readyToSign=true')
    );
    expect(upgradesRes.status).toBe(200);
    const upgrades: Array<{ id: string; lifecycle: string; date?: string }> =
      await upgradesRes.json();
    expect(
      upgrades.map(task => ({ id: task.id, lifecycle: task.lifecycle, date: task.date }))
    ).toEqual([
      { id: 'release-directory-disable', lifecycle: 'standby', date: undefined },
      { id: 'release-directory-register', lifecycle: 'standby', date: undefined },
      { id: 'update-verifier-hashes', lifecycle: 'standby', date: undefined },
      { id: ACTIVE_ID, lifecycle: 'active', date: '2026-10-01' },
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
  });

  it('validates standby forge script targets relative to active/evm and spawns with RECORD_STATE_DIFF=true', async () => {
    const taskDir = createInvocation('standby', STANDBY_ID, undefined, NetworkType.Sepolia);
    fs.writeFileSync(path.join(taskDir, 'Makefile'), 'deps:\n\t@true\n');
    const scriptDir = path.join(taskDir, 'script');
    fs.mkdirSync(scriptDir, { recursive: true });
    fs.writeFileSync(path.join(scriptDir, 'DelayUpgradeActivation.s.sol'), '// stub\n');

    await expect(
      validateUpgrade({
        upgradeId: STANDBY_ID,
        network: NetworkType.Sepolia,
        taskConfigFileName: 'base-signer',
      })
    ).rejects.toThrow('forge command failed with exit code 73');

    const recorded = fs
      .readFileSync(path.join(root, 'active', 'evm', 'from-forge-stub'), 'utf8')
      .split('\n');
    expect(recorded[0]).toBe('true');
    expect(recorded[1]).toContain(`${STANDBY_SCRIPT_REL}:DelayUpgradeActivation`);
  });

  it('rejects a standby profile whose forge script target escapes the repository root', async () => {
    const taskDir = createInvocation(
      'standby',
      STANDBY_ID,
      {
        'base-signer.json': makeProfile(
          'forge script --rpc-url http://127.0.0.1:1 ../../../outside/Evil.s.sol:Evil'
        ),
      },
      NetworkType.Sepolia
    );
    fs.writeFileSync(path.join(taskDir, 'Makefile'), 'deps:\n\t@true\n');

    await expect(
      validateUpgrade({
        upgradeId: STANDBY_ID,
        network: NetworkType.Sepolia,
        taskConfigFileName: 'base-signer',
      })
    ).rejects.toThrow(/Path traversal detected/);
    expect(fs.existsSync(path.join(root, 'active', 'evm', 'from-forge-stub'))).toBe(false);
  });

  it('runs make TASK_NETWORK=<network> deps inside validateUpgrade and populates active/evm/lib before simulation', async () => {
    const taskDir = createInvocation('standby', STANDBY_ID, undefined, NetworkType.Sepolia);
    const scriptDir = path.join(taskDir, 'script');
    fs.mkdirSync(scriptDir, { recursive: true });
    fs.writeFileSync(path.join(scriptDir, 'DelayUpgradeActivation.s.sol'), '// stub\n');
    fs.writeFileSync(
      path.join(taskDir, 'Makefile'),
      'deps:\n\t@test "$(TASK_NETWORK)" = sepolia\n\t@mkdir -p ../../../../active/evm/lib\n\t@printf ready > config/sepolia/deps-result\n'
    );

    await expect(
      validateUpgrade({
        upgradeId: STANDBY_ID,
        network: NetworkType.Sepolia,
        taskConfigFileName: 'base-signer',
      })
    ).rejects.toThrow('forge command failed with exit code 73');

    expect(fs.existsSync(path.join(root, 'active', 'evm', 'lib'))).toBe(true);
    expect(fs.readFileSync(path.join(taskDir, 'config', 'sepolia', 'deps-result'), 'utf8')).toBe(
      'ready'
    );
  });

  it('rejects mainnet standby tasks with skipTaskOriginValidation before running make deps or forge', async () => {
    const taskDir = createInvocation('standby', STANDBY_ID, undefined, NetworkType.Mainnet);
    fs.writeFileSync(
      path.join(taskDir, 'Makefile'),
      'deps:\n\t@printf ran > config/mainnet/deps-result\n'
    );

    await expect(
      validateUpgrade({
        upgradeId: STANDBY_ID,
        network: NetworkType.Mainnet,
        taskConfigFileName: 'base-signer',
      })
    ).rejects.toThrow(/skipTaskOriginValidation is not allowed on mainnet/i);

    expect(fs.existsSync(path.join(taskDir, 'config', 'mainnet', 'deps-result'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'active', 'evm', 'from-forge-stub'))).toBe(false);
  });
});
