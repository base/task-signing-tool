import os from 'os';
import path from 'path';
import { readFileSync, promises as fsp } from 'fs';
import { X509Certificate, generateKeyPairSync, createHash } from 'crypto';
import { fileURLToPath } from 'url';
import { spawn } from 'child_process';
import { HashAlgorithm } from '@sigstore/protobuf-specs';
import { TSAWitness } from '@sigstore/sign';
import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import {
  verifyTaskOrigin,
  verifyAllSignatures,
  signTaskWithCert,
  generateDeviceCertificate,
  assertTimestampAuthorityTrustedRoot,
  readLocalTaskCreatorIdentity,
  parseIdentityForRole,
  parseCertificateChainPEM,
  resolveSignatureHash,
  FacilitatorType,
} from '../scripts/genTaskOriginSig';
import { buildDeterministicTarballBuffer } from '../src/lib/task-origin-validate';
import { isAbortError } from '@/lib/abort';
import {
  createSelfSignedCertificate,
  writeSelfSignedCertificate,
  writeOttrMintStub,
} from '@/lib/__tests__/cert-helpers';
import { waitForPidFile, waitForProcessExit } from '@/lib/__tests__/process-helpers';
import type { TaskOriginRole } from '@/lib/types';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.resolve(__dirname, 'fixtures');
const GEN_TASK_ORIGIN_SIG_SCRIPT = path.resolve(__dirname, '../scripts/genTaskOriginSig.ts');
const VALID_TASK_FOLDER = path.join(FIXTURES_DIR, 'valid-task', 'config', 'chain1');
const VALID_SIGNATURES_DIR = path.join(FIXTURES_DIR, 'signatures/valid');
const INVALID_SIGNATURES_DIR = path.join(FIXTURES_DIR, 'signatures/invalid');
const MISSING_SIGNATURES_DIR = path.join(FIXTURES_DIR, 'signatures/missing');

const TASK_CREATOR_EMAIL = 'alexis.williams.1@coinbase.com';
const WRONG_TASK_CREATOR_EMAIL = 'test@test.com';

describe('parseIdentityForRole', () => {
  it.each<[string, TaskOriginRole, string]>([
    ['creator-signature.json', 'taskCreator', TASK_CREATOR_EMAIL],
    ['base-facilitator-signature.json', 'baseFacilitator', 'base-facilitators'],
    ['base-sc-facilitator-signature.json', 'securityCouncilFacilitator', 'base-sc-facilitators'],
  ])('strips the expected SAN URI scheme from %s for %s', (fixtureFile, role, expectedIdentity) => {
    const certificate = parseEndEntityCertificate(path.join(VALID_SIGNATURES_DIR, fixtureFile));
    expect(parseIdentityForRole(certificate, role)).toBe(expectedIdentity);
  });

  it('rejects certificates whose SAN URI scheme does not match the role', () => {
    const creatorCert = parseEndEntityCertificate(
      path.join(VALID_SIGNATURES_DIR, 'creator-signature.json')
    );
    const facilitatorCert = parseEndEntityCertificate(
      path.join(VALID_SIGNATURES_DIR, 'base-facilitator-signature.json')
    );
    expect(() => parseIdentityForRole(creatorCert, 'baseFacilitator')).toThrow(
      'does not use the expected "ldap:///" scheme'
    );
    expect(() => parseIdentityForRole(facilitatorCert, 'taskCreator')).toThrow(
      'does not use the expected "user:///" scheme'
    );
  });

  it('rejects facilitator certificates whose LDAP group does not match the role', () => {
    const baseCert = parseEndEntityCertificate(
      path.join(VALID_SIGNATURES_DIR, 'base-facilitator-signature.json')
    );
    const scCert = parseEndEntityCertificate(
      path.join(VALID_SIGNATURES_DIR, 'base-sc-facilitator-signature.json')
    );
    expect(() => parseIdentityForRole(baseCert, 'securityCouncilFacilitator')).toThrow(
      'does not match expected group "base-sc-facilitators"'
    );
    expect(() => parseIdentityForRole(scCert, 'baseFacilitator')).toThrow(
      'does not match expected group "base-facilitators"'
    );
  });

  it('rejects certificates without a user:/// or ldap:/// SAN URI', () => {
    const certificate = new X509Certificate(createSelfSignedCertificate().certPem);
    expect(() => parseIdentityForRole(certificate, 'taskCreator')).toThrow();
  });
});

describe('resolveSignatureHash', () => {
  const ecPrivateKeyPem = (namedCurve: string): string =>
    generateKeyPairSync('ec', { namedCurve }).privateKey.export({
      type: 'pkcs8',
      format: 'pem',
    }) as string;

  it.each<[string, string, HashAlgorithm]>([
    ['prime256v1', 'sha256', HashAlgorithm.SHA2_256],
    ['secp384r1', 'sha384', HashAlgorithm.SHA2_384],
    ['secp521r1', 'sha512', HashAlgorithm.SHA2_512],
  ])('maps EC curve %s to %s', (curve, nodeDigest, sigstoreAlgorithm) => {
    const result = resolveSignatureHash(ecPrivateKeyPem(curve));
    expect(result.nodeDigest).toBe(nodeDigest);
    expect(result.sigstoreAlgorithm).toBe(sigstoreAlgorithm);
  });

  it('defaults to sha256 for a non-EC (RSA) key', () => {
    const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
      type: 'pkcs8',
      format: 'pem',
    }) as string;
    const result = resolveSignatureHash(pem);
    expect(result.nodeDigest).toBe('sha256');
    expect(result.sigstoreAlgorithm).toBe(HashAlgorithm.SHA2_256);
  });
});

describe('parseCertificateChainPEM', () => {
  it('parses every certificate in a full certificate chain', () => {
    const { pem, rawBytesBase64 } = certificateChainFromBundle(
      path.join(VALID_SIGNATURES_DIR, 'creator-signature.json')
    );

    const ders = parseCertificateChainPEM(pem);

    expect(ders).toHaveLength(4);
    expect(ders.map(der => der.toString('base64'))).toEqual(rawBytesBase64);
  });

  it('returns an empty array when there are no certificates', () => {
    expect(parseCertificateChainPEM('invalid')).toHaveLength(0);
  });
});

function registerVerificationHooks() {
  let originalExitCode: number | undefined;

  beforeEach(() => {
    originalExitCode = process.exitCode as number | undefined;
    process.exitCode = undefined;
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = originalExitCode;
    jest.restoreAllMocks();
  });
}

describe('verifyTaskOrigin', () => {
  registerVerificationHooks();

  describe('valid signatures', () => {
    it.each<[string, FacilitatorType | undefined, string | undefined]>([
      ['task creator', undefined, TASK_CREATOR_EMAIL],
      ['base facilitator', 'base', undefined],
      ['security council facilitator', 'security-council', undefined],
    ])('validates a valid %s signature', async (_label, facilitator, commonName) => {
      await verifyTaskOrigin(VALID_TASK_FOLDER, VALID_SIGNATURES_DIR, facilitator, commonName);

      expect(process.exitCode).toBeUndefined();
    });
  });

  describe('invalid signatures', () => {
    it.each<[string, FacilitatorType | undefined, string | undefined]>([
      ['task creator', undefined, TASK_CREATOR_EMAIL],
      ['base facilitator', 'base', undefined],
      ['security council facilitator', 'security-council', undefined],
    ])('fails validation with an invalid %s signature', async (_label, facilitator, commonName) => {
      await verifyTaskOrigin(VALID_TASK_FOLDER, INVALID_SIGNATURES_DIR, facilitator, commonName);

      expect(process.exitCode).toBe(1);
    });
  });

  describe('missing common name', () => {
    it('sets exitCode to 1 when common-name is missing for task creator', async () => {
      await verifyTaskOrigin(
        VALID_TASK_FOLDER,
        VALID_SIGNATURES_DIR,
        undefined, // no facilitator
        undefined // no common name
      );

      expect(process.exitCode).toBe(1);
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining('--common-name is required')
      );
    });
  });
});

describe('verifyAllSignatures', () => {
  registerVerificationHooks();

  it('validates successfully when all 3 signatures are valid', async () => {
    const tmpBefore = (await fsp.readdir(os.tmpdir())).filter(name =>
      name.startsWith('task-origin-')
    );
    const cwdBefore = (await fsp.readdir(process.cwd())).filter(name => name.endsWith('.tar'));
    await verifyAllSignatures(VALID_TASK_FOLDER, VALID_SIGNATURES_DIR, TASK_CREATOR_EMAIL);

    expect(process.exitCode).toBeUndefined();
    expect(
      (await fsp.readdir(os.tmpdir())).filter(name => name.startsWith('task-origin-'))
    ).toEqual(tmpBefore);
    expect((await fsp.readdir(process.cwd())).filter(name => name.endsWith('.tar'))).toEqual(
      cwdBefore
    );
  });

  it('fails validation when one or more signatures are missing', async () => {
    await verifyAllSignatures(VALID_TASK_FOLDER, MISSING_SIGNATURES_DIR, TASK_CREATOR_EMAIL);

    expect(process.exitCode).toBe(1);
  });

  it('fails validation when all signatures are invalid', async () => {
    await verifyAllSignatures(VALID_TASK_FOLDER, INVALID_SIGNATURES_DIR, TASK_CREATOR_EMAIL);

    expect(process.exitCode).toBe(1);
  });

  it('fails validation with wrong common name for task creator', async () => {
    await verifyAllSignatures(VALID_TASK_FOLDER, VALID_SIGNATURES_DIR, WRONG_TASK_CREATOR_EMAIL);

    expect(process.exitCode).toBe(1);
  });

  it('records failure for all three roles and sets exitCode to 1 when tarball build fails', async () => {
    const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'verify-all-symlink-'));
    try {
      await fsp.mkdir(path.join(directory, 'lib'));
      const realFile = path.join(directory, 'task.json');
      await fsp.writeFile(realFile, '{}');
      await fsp.symlink(realFile, path.join(directory, 'link.json'));

      await verifyAllSignatures(directory, VALID_SIGNATURES_DIR, TASK_CREATOR_EMAIL);

      expect(process.exitCode).toBe(1);
      const output = (console.log as jest.Mock).mock.calls.map(call => call.join(' ')).join('\n');
      expect(output).toContain('✗ Task Creator');
      expect(output).toContain('✗ Base Facilitator');
      expect(output).toContain('✗ Security Council Facilitator');
      expect(output).toContain('TOTAL: 0/3 signatures valid');
      expect(output).toMatch(/Symbolic links.*link\.json/i);
    } finally {
      await fsp.rm(directory, { recursive: true, force: true });
    }
  });
});

describe('signTaskWithCert', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'sign-task-'));
    jest.spyOn(TSAWitness.prototype, 'testify').mockResolvedValue({ rfc3161Timestamps: [] });
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(async () => {
    await fsp.rm(directory, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  it('generate sigstore v0.2 bundle', async () => {
    const tmpBefore = (await fsp.readdir(os.tmpdir())).filter(name =>
      name.startsWith('task-origin-')
    );
    const cwdBefore = (await fsp.readdir(process.cwd())).filter(name => name.endsWith('.tar'));
    const { keyPath, certPath } = writeSelfSignedCertificate(directory, {
      sanUri: 'user:///test@example.com',
    });
    const taskFolder = path.join(directory, 'task');
    await fsp.mkdir(path.join(taskFolder, 'lib'), { recursive: true });
    await fsp.writeFile(path.join(taskFolder, 'task.json'), '{}');
    const signatureDir = path.join(directory, 'signatures');
    await fsp.mkdir(signatureDir);

    const signatureFile = await signTaskWithCert(
      taskFolder,
      signatureDir,
      certPath,
      keyPath,
      'taskCreator'
    );

    expect(signatureFile).toBeDefined();
    const bundle = JSON.parse(await fsp.readFile(signatureFile!, 'utf8'));

    expect(bundle.mediaType).toBe('application/vnd.dev.sigstore.bundle+json;version=0.2');
    expect(bundle.messageSignature.signature).toBeTruthy();

    expect(bundle.messageSignature.messageDigest.algorithm).toBe('SHA2_256'); // RSA key -> SHA-256
    expect(bundle.verificationMaterial.x509CertificateChain.certificates[0].rawBytes).toBeTruthy();

    const tarball = await buildDeterministicTarballBuffer(taskFolder);
    const expectedDigest = createHash('sha256').update(new Uint8Array(tarball)).digest('base64');
    expect(bundle.messageSignature.messageDigest.digest).toBe(expectedDigest);
    expect(
      (await fsp.readdir(os.tmpdir())).filter(name => name.startsWith('task-origin-'))
    ).toEqual(tmpBefore);
    expect((await fsp.readdir(process.cwd())).filter(name => name.endsWith('.tar'))).toEqual(
      cwdBefore
    );
  });

  it('aborts before calling TSA or writing a signature when signal is already aborted', async () => {
    const { keyPath, certPath } = writeSelfSignedCertificate(directory, {
      sanUri: 'user:///test@example.com',
    });
    const taskFolder = path.join(directory, 'task');
    await fsp.mkdir(path.join(taskFolder, 'lib'), { recursive: true });
    await fsp.writeFile(path.join(taskFolder, 'task.json'), '{}');
    const signatureDir = path.join(directory, 'signatures');
    await fsp.mkdir(signatureDir);

    const controller = new AbortController();
    controller.abort(new Error('Received SIGTERM'));

    let caught: unknown;
    try {
      await signTaskWithCert(taskFolder, signatureDir, certPath, keyPath, 'taskCreator', {
        signal: controller.signal,
      });
    } catch (err) {
      caught = err;
    }

    expect(isAbortError(caught)).toBe(true);
    expect(TSAWitness.prototype.testify).not.toHaveBeenCalled();
    expect(await fsp.readdir(signatureDir)).toEqual([]);
  });

  it('skips writing a signature file when aborted while TSA request is in flight', async () => {
    // TSAWitness does not accept an AbortSignal; abort takes effect once testify settles or times out.
    let markTestifyCalled!: () => void;
    const testifyCalled = new Promise<void>(resolve => {
      markTestifyCalled = resolve;
    });
    let resolveTestify!: (value: { rfc3161Timestamps: [] }) => void;
    jest.spyOn(TSAWitness.prototype, 'testify').mockImplementation(() => {
      markTestifyCalled();
      return new Promise(resolve => {
        resolveTestify = resolve;
      });
    });

    const { keyPath, certPath } = writeSelfSignedCertificate(directory, {
      sanUri: 'user:///test@example.com',
    });
    const taskFolder = path.join(directory, 'task');
    await fsp.mkdir(path.join(taskFolder, 'lib'), { recursive: true });
    await fsp.writeFile(path.join(taskFolder, 'task.json'), '{}');
    const signatureDir = path.join(directory, 'signatures');
    await fsp.mkdir(signatureDir);

    const controller = new AbortController();
    const abortReason = new Error('Received SIGTERM');
    const signPromise = signTaskWithCert(
      taskFolder,
      signatureDir,
      certPath,
      keyPath,
      'taskCreator',
      { signal: controller.signal }
    );
    void signPromise.catch(() => {});

    await testifyCalled;
    controller.abort(abortReason);
    resolveTestify({ rfc3161Timestamps: [] });

    let caught: unknown;
    try {
      await signPromise;
    } catch (err) {
      caught = err;
    }

    expect(isAbortError(caught)).toBe(true);
    expect((caught as Error).cause).toBe(abortReason);
    expect(await fsp.readdir(signatureDir)).toEqual([]);
  });
});

describe('assertTimestampAuthorityTrustedRoot', () => {
  it('does not throw when the configured TSA matches the bundled trusted root', () => {
    expect(() => assertTimestampAuthorityTrustedRoot()).not.toThrow();
  });
});

describe('readLocalTaskCreatorIdentity', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'gen-task-origin-cert-'));
  });

  afterEach(async () => {
    await fsp.rm(directory, { recursive: true, force: true });
  });

  it('returns identity for an unexpired user:/// certificate', async () => {
    const { certPath } = writeSelfSignedCertificate(directory, {
      sanUri: 'user:///alice@coinbase.com',
    });
    await expect(readLocalTaskCreatorIdentity(certPath)).resolves.toEqual({
      status: 'valid',
      certPath,
      identity: 'alice@coinbase.com',
    });
  });

  it('reads the leaf identity from a multi-certificate PEM chain', async () => {
    const leaf = createSelfSignedCertificate({ sanUri: 'user:///alice@coinbase.com' });
    const intermediate = createSelfSignedCertificate({ sanUri: 'ldap:///base-facilitators' });
    const chainPath = path.join(directory, 'chain.pem');
    await fsp.writeFile(chainPath, `${leaf.certPem}\n${intermediate.certPem}`);

    await expect(readLocalTaskCreatorIdentity(chainPath)).resolves.toEqual({
      status: 'valid',
      certPath: chainPath,
      identity: 'alice@coinbase.com',
    });
  });

  it('distinguishes missing certificates from malformed certificates', async () => {
    const missingPath = path.join(directory, 'missing.pem');
    await expect(readLocalTaskCreatorIdentity(missingPath)).resolves.toEqual({
      status: 'missing',
      certPath: missingPath,
    });

    const badPath = path.join(directory, 'bad.pem');
    await fsp.writeFile(badPath, 'not a pem certificate');
    await expect(readLocalTaskCreatorIdentity(badPath)).resolves.toEqual({
      status: 'skipped',
      certPath: badPath,
      reason: 'malformed certificate',
    });

    await expect(readLocalTaskCreatorIdentity(directory)).resolves.toEqual({
      status: 'skipped',
      certPath: directory,
      reason: 'file could not be read',
    });
  });

  it('skips expired and not-yet-valid certificates', async () => {
    const now = new Date('2026-06-15T12:00:00Z');
    const expiredPath = path.join(directory, 'expired.pem');
    await fsp.writeFile(
      expiredPath,
      createSelfSignedCertificate({
        sanUri: 'user:///alice@coinbase.com',
        notBefore: new Date('2026-06-13T12:00:00Z'),
        notAfter: new Date('2026-06-14T12:00:00Z'),
      }).certPem
    );
    await expect(readLocalTaskCreatorIdentity(expiredPath, { now })).resolves.toEqual({
      status: 'skipped',
      certPath: expiredPath,
      reason: 'certificate is expired',
    });

    const futurePath = path.join(directory, 'future.pem');
    await fsp.writeFile(
      futurePath,
      createSelfSignedCertificate({
        sanUri: 'user:///alice@coinbase.com',
        notBefore: new Date('2026-06-16T12:00:00Z'),
        notAfter: new Date('2026-06-17T12:00:00Z'),
      }).certPem
    );
    await expect(readLocalTaskCreatorIdentity(futurePath, { now })).resolves.toEqual({
      status: 'skipped',
      certPath: futurePath,
      reason: 'certificate is not yet valid',
    });
  });

  it('tolerates up to 60s of local clock lag on certificate notBefore', async () => {
    const now = new Date('2026-06-15T12:00:00Z');
    const withinSkewPath = path.join(directory, 'within-skew.pem');
    await fsp.writeFile(
      withinSkewPath,
      createSelfSignedCertificate({
        sanUri: 'user:///alice@coinbase.com',
        notBefore: new Date('2026-06-15T12:01:00Z'),
        notAfter: new Date('2026-06-16T12:01:00Z'),
      }).certPem
    );
    await expect(readLocalTaskCreatorIdentity(withinSkewPath, { now })).resolves.toEqual({
      status: 'valid',
      certPath: withinSkewPath,
      identity: 'alice@coinbase.com',
    });

    const beyondSkewPath = path.join(directory, 'beyond-skew.pem');
    await fsp.writeFile(
      beyondSkewPath,
      createSelfSignedCertificate({
        sanUri: 'user:///alice@coinbase.com',
        notBefore: new Date('2026-06-15T12:01:01Z'),
        notAfter: new Date('2026-06-16T12:01:01Z'),
      }).certPem
    );
    await expect(readLocalTaskCreatorIdentity(beyondSkewPath, { now })).resolves.toEqual({
      status: 'skipped',
      certPath: beyondSkewPath,
      reason: 'certificate is not yet valid',
    });
  });

  it('rejects an invalid now date with RangeError', async () => {
    const { certPath } = writeSelfSignedCertificate(directory, {
      sanUri: 'user:///alice@coinbase.com',
    });
    await expect(
      readLocalTaskCreatorIdentity(certPath, { now: new Date('invalid') })
    ).rejects.toThrow(RangeError);
  });

  it('skips ldap:/// facilitator certificates', async () => {
    const { certPath } = writeSelfSignedCertificate(directory, {
      sanUri: 'ldap:///base-facilitators',
    });
    await expect(readLocalTaskCreatorIdentity(certPath)).resolves.toEqual({
      status: 'skipped',
      certPath,
      reason: 'not a user:/// task creator certificate',
    });
  });

  it('propagates AbortError instead of swallowing an aborted signal', async () => {
    const { certPath } = writeSelfSignedCertificate(directory, {
      sanUri: 'user:///alice@coinbase.com',
    });
    const controller = new AbortController();
    const abortReason = new Error('cancelled');
    controller.abort(abortReason);

    let caught: unknown;
    try {
      await readLocalTaskCreatorIdentity(certPath, { signal: controller.signal });
    } catch (err) {
      caught = err;
    }

    expect(isAbortError(caught)).toBe(true);
    expect((caught as Error).cause).toBe(abortReason);
  });
});

describe('generateDeviceCertificate', () => {
  let tmpRoot: string;
  let origPath: string | undefined;

  beforeEach(async () => {
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'gen-device-cert-'));
    await fsp.mkdir(path.join(tmpRoot, 'bin'), { recursive: true });
    origPath = process.env.PATH;
    process.env.PATH = `${path.join(tmpRoot, 'bin')}${path.delimiter}${origPath ?? ''}`;
    jest.spyOn(os, 'homedir').mockReturnValue(tmpRoot);
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(async () => {
    if (origPath === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = origPath;
    }
    jest.restoreAllMocks();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  it.each<[FacilitatorType, string]>([
    ['base', 'base-facilitators'],
    ['security-council', 'base-sc-facilitators'],
  ])(
    'passes --requested-sso-groups, stages under ~/.ottr, and installs cert and key for %s facilitator',
    async (facilitator, expectedGroup) => {
      const argsFile = path.join(tmpRoot, 'ottr-args.json');
      const minted = createSelfSignedCertificate({ sanUri: `ldap:///${expectedGroup}` });
      await writeOttrMintStub(tmpRoot, { ...minted, argsFile });

      const result = await generateDeviceCertificate(facilitator);
      const ottrDir = path.join(tmpRoot, '.ottr');
      const expectedCertPath = path.join(ottrDir, 'device-certificate.pem');
      const expectedKeyPath = path.join(ottrDir, 'device-certificate-key.pem');

      expect(result).toEqual({
        certPath: expectedCertPath,
        keyPath: expectedKeyPath,
        identity: expectedGroup,
      });
      expect(await fsp.readFile(expectedCertPath, 'utf8')).toBe(minted.certPem);
      expect(await fsp.readFile(expectedKeyPath, 'utf8')).toBe(minted.keyPem);
      expect((await fsp.readdir(ottrDir)).sort()).toEqual([
        'device-certificate-key.pem',
        'device-certificate.pem',
      ]);

      const capturedArgs = JSON.parse(await fsp.readFile(argsFile, 'utf8')) as string[];
      const certIdx = capturedArgs.indexOf('--certificate-path');
      const keyIdx = capturedArgs.indexOf('--private-key-path');
      const stagedCertPath = capturedArgs[certIdx + 1];
      const stagedKeyPath = capturedArgs[keyIdx + 1];
      expect(path.dirname(stagedCertPath)).toBe(path.dirname(stagedKeyPath));
      expect(path.dirname(path.dirname(stagedCertPath))).toBe(ottrDir);
      expect(path.basename(path.dirname(stagedCertPath))).toMatch(/^\.tmp-/);
      expect(path.basename(stagedCertPath)).toBe('device-certificate.pem');
      expect(path.basename(stagedKeyPath)).toBe('device-certificate-key.pem');
      expect(capturedArgs).toEqual([
        'generate',
        'device-certificate',
        '--environment',
        'production',
        '--region',
        'us-east-1',
        '--extended-key-usage=CodeSigningCertificate',
        '--certificate-path',
        stagedCertPath,
        '--private-key-path',
        stagedKeyPath,
        '--requested-sso-groups',
        expectedGroup,
      ]);
    }
  );

  it('throws when ottr-cli exits with a non-zero code', async () => {
    await fsp.writeFile(path.join(tmpRoot, 'bin', 'ottr-cli'), '#!/bin/sh\nexit 2\n', {
      mode: 0o755,
    });
    await expect(generateDeviceCertificate(undefined)).rejects.toThrow(
      'Device certificate generation failed with exit code 2'
    );
  });

  it('throws when ottr-cli is terminated by an external signal', async () => {
    await fsp.writeFile(path.join(tmpRoot, 'bin', 'ottr-cli'), '#!/bin/sh\nkill -TERM $$\n', {
      mode: 0o755,
    });
    await expect(generateDeviceCertificate(undefined)).rejects.toThrow(
      'Device certificate generation terminated by signal SIGTERM'
    );
  });

  it('rejects a certificate for the wrong role and preserves any existing cert', async () => {
    const ottrDir = path.join(tmpRoot, '.ottr');
    const existingCert = createSelfSignedCertificate({ sanUri: 'user:///existing@coinbase.com' });
    await fsp.mkdir(ottrDir, { recursive: true });
    await fsp.writeFile(path.join(ottrDir, 'device-certificate.pem'), existingCert.certPem);
    await fsp.writeFile(path.join(ottrDir, 'device-certificate-key.pem'), existingCert.keyPem);

    const wrongRole = createSelfSignedCertificate({ sanUri: 'ldap:///base-facilitators' });
    await writeOttrMintStub(tmpRoot, wrongRole);

    await expect(generateDeviceCertificate(undefined)).rejects.toThrow(
      /does not use the expected "user:\/\/\/" scheme/i
    );
    expect(await fsp.readFile(path.join(ottrDir, 'device-certificate.pem'), 'utf8')).toBe(
      existingCert.certPem
    );
    expect((await fsp.readdir(ottrDir)).filter(name => name.startsWith('.tmp-'))).toEqual([]);
  });

  it('fails instead of reusing a pre-existing valid cert when ottr-cli writes nothing', async () => {
    const ottrDir = path.join(tmpRoot, '.ottr');
    const existingCert = createSelfSignedCertificate({ sanUri: 'user:///existing@coinbase.com' });
    await fsp.mkdir(ottrDir, { recursive: true });
    await fsp.writeFile(path.join(ottrDir, 'device-certificate.pem'), existingCert.certPem);
    await fsp.writeFile(path.join(ottrDir, 'device-certificate-key.pem'), existingCert.keyPem);
    await fsp.writeFile(path.join(tmpRoot, 'bin', 'ottr-cli'), '#!/bin/sh\nexit 0\n', {
      mode: 0o755,
    });

    await expect(generateDeviceCertificate(undefined)).rejects.toThrow(/ENOENT/);
    expect(await fsp.readFile(path.join(ottrDir, 'device-certificate.pem'), 'utf8')).toBe(
      existingCert.certPem
    );
    expect((await fsp.readdir(ottrDir)).filter(name => name.startsWith('.tmp-'))).toEqual([]);
  });

  it('fails without overwriting existing cert when ottr-cli omits the private key', async () => {
    const ottrDir = path.join(tmpRoot, '.ottr');
    const existingCert = createSelfSignedCertificate({ sanUri: 'user:///existing@coinbase.com' });
    await fsp.mkdir(ottrDir, { recursive: true });
    await fsp.writeFile(path.join(ottrDir, 'device-certificate.pem'), existingCert.certPem);
    await fsp.writeFile(path.join(ottrDir, 'device-certificate-key.pem'), existingCert.keyPem);

    const minted = createSelfSignedCertificate({ sanUri: 'user:///fresh@coinbase.com' });
    const certFixture = path.join(tmpRoot, 'minted-cert.pem');
    await fsp.writeFile(certFixture, minted.certPem);
    const stubScript = path.join(tmpRoot, 'ottr-cert-only.cjs');
    await fsp.writeFile(
      stubScript,
      [
        "const fs = require('fs');",
        "const certIdx = process.argv.indexOf('--certificate-path');",
        `fs.copyFileSync(${JSON.stringify(certFixture)}, process.argv[certIdx + 1]);`,
      ].join('\n')
    );
    await fsp.writeFile(
      path.join(tmpRoot, 'bin', 'ottr-cli'),
      `#!/bin/sh\nexec "${process.execPath}" "${stubScript}" "$@"\n`,
      { mode: 0o755 }
    );

    await expect(generateDeviceCertificate(undefined)).rejects.toThrow(/ENOENT/);
    expect(await fsp.readFile(path.join(ottrDir, 'device-certificate.pem'), 'utf8')).toBe(
      existingCert.certPem
    );
    expect((await fsp.readdir(ottrDir)).filter(name => name.startsWith('.tmp-'))).toEqual([]);
  });
});

describe('genTaskOriginSig CLI sign signal handling', () => {
  async function runSignSignalCase(options: {
    prefix: string;
    buildOttrStub: (pidFile: string) => string;
    detached?: boolean;
    sendSignal: (childPid: number) => void;
  }): Promise<{ exit: { code: number | null; signal: NodeJS.Signals | null }; stderr: string }> {
    const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), options.prefix));
    const binDir = path.join(tmpRoot, 'bin');
    const pidFile = path.join(tmpRoot, 'ottr.pid');
    await fsp.mkdir(binDir, { recursive: true });
    await fsp.writeFile(path.join(binDir, 'ottr-cli'), options.buildOttrStub(pidFile), {
      mode: 0o755,
    });

    const child = spawn(
      'node',
      ['--import', 'tsx', GEN_TASK_ORIGIN_SIG_SCRIPT, 'sign', '--task-folder', VALID_TASK_FOLDER],
      {
        detached: options.detached ?? false,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
          HOME: tmpRoot,
        },
      }
    );
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
      child.once('close', (code, signal) => resolve({ code, signal }));
    });

    let ottrPid: number | undefined;
    try {
      ottrPid = await waitForPidFile(pidFile, 15_000);
      options.sendSignal(child.pid!);
      const exit = await done;
      await expect(waitForProcessExit(ottrPid, 5_000)).resolves.toBe(true);
      return { exit, stderr };
    } finally {
      if (ottrPid) {
        try {
          process.kill(ottrPid, 'SIGKILL');
        } catch {
          // Already terminated.
        }
      }
      if (options.detached && child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // Already terminated.
        }
      } else {
        child.kill('SIGKILL');
      }
      await fsp.rm(tmpRoot, { recursive: true, force: true });
    }
  }

  it('aborts an in-flight ottr-cli run on SIGTERM and exits 143', async () => {
    const { exit, stderr } = await runSignSignalCase({
      prefix: 'gen-task-origin-sigterm-',
      buildOttrStub: pidFile =>
        `#!/bin/sh\necho $$ > "${pidFile}.tmp" && mv "${pidFile}.tmp" "${pidFile}"\nexec sleep 60\n`,
      sendSignal: childPid => process.kill(childPid, 'SIGTERM'),
    });

    expect(exit).toEqual({ code: 128 + os.constants.signals.SIGTERM, signal: null });
    expect(stderr).toContain('Aborted by SIGTERM');
  });

  it('aborts cleanly on foreground process-group SIGINT and exits 130 without spurious errors', async () => {
    // detached: true puts the CLI and its interactive ottr-cli child in a dedicated process
    // group so process.kill(-child.pid, 'SIGINT') mirrors terminal Ctrl-C delivery to both.
    const { exit, stderr } = await runSignSignalCase({
      prefix: 'gen-task-origin-sigint-',
      detached: true,
      buildOttrStub: pidFile =>
        `#!/bin/sh\necho $$ > "${pidFile}.tmp" && mv "${pidFile}.tmp" "${pidFile}"\nexec sleep 60\n`,
      sendSignal: childPid => process.kill(-childPid, 'SIGINT'),
    });

    expect(exit).toEqual({ code: 128 + os.constants.signals.SIGINT, signal: null });
    expect(stderr).toContain('Aborted by SIGINT');
    expect(stderr).not.toContain('Error:');
  });

  it('aborts cleanly on foreground SIGINT when ottr-cli traps SIGINT and exits non-zero', async () => {
    const { exit, stderr } = await runSignSignalCase({
      prefix: 'gen-task-origin-sigint-trap-',
      detached: true,
      buildOttrStub: pidFile =>
        `#!/bin/sh\nexec "${process.execPath}" -e 'const fs = require("fs"); const p = process.argv[1]; process.on("SIGINT", () => process.exit(130)); fs.writeFileSync(p + ".tmp", String(process.pid)); fs.renameSync(p + ".tmp", p); setInterval(() => {}, 1000);' "${pidFile}"\n`,
      sendSignal: childPid => process.kill(-childPid, 'SIGINT'),
    });

    expect(exit).toEqual({ code: 128 + os.constants.signals.SIGINT, signal: null });
    expect(stderr).toContain('Aborted by SIGINT');
    expect(stderr).not.toContain('Error:');
  });
});

function parseEndEntityCertificate(bundlePath: string): X509Certificate {
  const bundle = JSON.parse(readFileSync(bundlePath, 'utf8'));
  const rawBytes = bundle.verificationMaterial.x509CertificateChain.certificates[0].rawBytes;
  return new X509Certificate(new Uint8Array(Buffer.from(rawBytes, 'base64')));
}

// Returns the full certificate chain from a Sigstore bundle as a PEM string,
// alongside the original per-certificate DER (base64).
function certificateChainFromBundle(bundlePath: string): {
  pem: string;
  rawBytesBase64: string[];
} {
  const bundle = JSON.parse(readFileSync(bundlePath, 'utf8'));
  const certificates = bundle.verificationMaterial.x509CertificateChain.certificates as {
    rawBytes: string;
  }[];
  const rawBytesBase64 = certificates.map(c => c.rawBytes);
  const pem = certificates
    .map(c => new X509Certificate(new Uint8Array(Buffer.from(c.rawBytes, 'base64'))).toString())
    .join('');
  return { pem, rawBytesBase64 };
}
