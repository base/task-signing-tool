import os from 'os';
import path from 'path';
import { readFileSync, promises as fsp } from 'fs';
import { X509Certificate, generateKeyPairSync, createHash } from 'crypto';
import { fileURLToPath } from 'url';
import { spawn } from 'child_process';
import { HashAlgorithm } from '@sigstore/protobuf-specs';
import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import {
  verifyTaskOrigin,
  verifyAllSignatures,
  signTaskWithCert,
  AbortableTSAWitness,
  generateDeviceCertificate,
  assertTimestampAuthorityTrustedRoot,
  assertCertificateValid,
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
} from '@/lib/__tests__/cert-helpers';
import { startTestServer } from '@/lib/__tests__/http-helpers';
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

describe('assertCertificateValid', () => {
  it('accepts a certificate whose validity window includes now', () => {
    const cert = new X509Certificate(createSelfSignedCertificate().certPem);
    expect(() => assertCertificateValid(cert)).not.toThrow();
  });

  it('rejects an expired certificate', () => {
    const cert = new X509Certificate(
      createSelfSignedCertificate({
        notBefore: new Date(Date.now() - 120_000),
        notAfter: new Date(Date.now() - 60_000),
      }).certPem
    );
    expect(() => assertCertificateValid(cert)).toThrow(/expired at/i);
  });

  it('rejects a not-yet-valid certificate', () => {
    const cert = new X509Certificate(
      createSelfSignedCertificate({
        notBefore: new Date(Date.now() + 60_000),
        notAfter: new Date(Date.now() + 120_000),
      }).certPem
    );
    expect(() => assertCertificateValid(cert)).toThrow(/not valid until/i);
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
    jest
      .spyOn(AbortableTSAWitness.prototype, 'testify')
      .mockResolvedValue({ rfc3161Timestamps: [] });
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
    expect(AbortableTSAWitness.prototype.testify).not.toHaveBeenCalled();
    expect(await fsp.readdir(signatureDir)).toEqual([]);
  });

  it('aborts an in-flight TSA request without writing a signature file', async () => {
    jest.restoreAllMocks();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    let markFetchCalled!: () => void;
    const fetchCalled = new Promise<void>(resolve => {
      markFetchCalled = resolve;
    });
    let receivedSignal: AbortSignal | null | undefined;
    jest.spyOn(globalThis, 'fetch').mockImplementation((_input, init) => {
      receivedSignal = init?.signal;
      markFetchCalled();
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => reject(init.signal?.reason ?? new Error('aborted')),
          { once: true }
        );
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

    await fetchCalled;
    controller.abort(abortReason);

    let caught: unknown;
    try {
      await signPromise;
    } catch (err) {
      caught = err;
    }

    expect(receivedSignal?.aborted).toBe(true);
    expect(isAbortError(caught)).toBe(true);
    expect((caught as Error).cause).toBe(abortReason);
    expect(await fsp.readdir(signatureDir)).toEqual([]);
  });
});

describe('AbortableTSAWitness', () => {
  const sampleContent = {
    $case: 'messageSignature' as const,
    messageSignature: {
      signature: Buffer.from('test-signature-bytes'),
      messageDigest: { algorithm: HashAlgorithm.SHA2_256, digest: Buffer.alloc(32) },
    },
  };

  it('posts sha256 artifactHash and returns the raw RFC3161 timestamp bytes', async () => {
    let receivedMethod: string | undefined;
    let receivedContentType: string | undefined;
    let receivedBody = '';
    const expectedTimestamp = Buffer.from([0x30, 0x82, 0x01, 0x02]);
    const server = await startTestServer((req, res) => {
      receivedMethod = req.method;
      receivedContentType = req.headers['content-type'];
      req.setEncoding('utf8');
      req.on('data', chunk => {
        receivedBody += chunk;
      });
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/timestamp-reply' });
        res.end(expectedTimestamp);
      });
    });
    try {
      const witness = new AbortableTSAWitness(`${server.url}/api/v1/timestamp`);
      const result = await witness.testify(sampleContent);
      expect(receivedMethod).toBe('POST');
      expect(receivedContentType).toBe('application/json');
      expect(JSON.parse(receivedBody)).toEqual({
        artifactHash: createHash('sha256')
          .update(new Uint8Array(sampleContent.messageSignature.signature))
          .digest('base64'),
        hashAlgorithm: 'sha256',
      });
      expect(result).toEqual({
        rfc3161Timestamps: [{ signedTimestamp: expectedTimestamp }],
      });
    } finally {
      await server.close();
    }
  });

  it('cancels an in-flight HTTP request and closes the socket when aborted', async () => {
    let markRequestReceived!: () => void;
    const requestReceived = new Promise<void>(resolve => {
      markRequestReceived = resolve;
    });
    let markRequestClosed!: () => void;
    const requestClosed = new Promise<void>(resolve => {
      markRequestClosed = resolve;
    });
    const server = await startTestServer(req => {
      req.on('close', () => markRequestClosed());
      markRequestReceived();
      // Intentionally keep the connection open until the client aborts.
    });
    try {
      const controller = new AbortController();
      const abortReason = new Error('Received SIGTERM');
      const witness = new AbortableTSAWitness(`${server.url}/api/v1/timestamp`, {
        signal: controller.signal,
        timeoutMs: 30_000,
      });
      const promise = witness.testify(sampleContent);
      void promise.catch(() => {});

      await requestReceived;
      controller.abort(abortReason);

      let caught: unknown;
      try {
        await promise;
      } catch (err) {
        caught = err;
      }
      expect(isAbortError(caught)).toBe(true);
      expect((caught as Error).cause).toBe(abortReason);
      await requestClosed;
    } finally {
      await server.close();
    }
  });

  it('rejects with a timeout error when the TSA server does not respond in time', async () => {
    const server = await startTestServer(() => {
      // Intentionally never respond.
    });
    try {
      const witness = new AbortableTSAWitness(`${server.url}/api/v1/timestamp`, {
        timeoutMs: 75,
      });
      await expect(witness.testify(sampleContent)).rejects.toThrow(/timed out after 75ms/);
    } finally {
      await server.close();
    }
  });

  it('rejects with status details on non-2xx TSA responses', async () => {
    const server = await startTestServer((_req, res) => {
      res.writeHead(503, { 'Content-Type': 'text/plain' });
      res.end('service unavailable');
    });
    try {
      const witness = new AbortableTSAWitness(`${server.url}/api/v1/timestamp`);
      await expect(witness.testify(sampleContent)).rejects.toThrow(
        'TSA request failed with HTTP 503: service unavailable'
      );
    } finally {
      await server.close();
    }
  });

  it('rejects an empty HTTP 200 TSA response', async () => {
    const server = await startTestServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/timestamp-reply' });
      res.end();
    });
    try {
      const witness = new AbortableTSAWitness(`${server.url}/api/v1/timestamp`);
      await expect(witness.testify(sampleContent)).rejects.toThrow(
        'TSA returned an empty timestamp response.'
      );
    } finally {
      await server.close();
    }
  });

  it('rejects oversized TSA responses exceeding the 1 MiB cap', async () => {
    const server = await startTestServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/timestamp-reply' });
      res.end(Buffer.alloc(1 * 1024 * 1024 + 1, 0x30));
    });
    try {
      const witness = new AbortableTSAWitness(`${server.url}/api/v1/timestamp`);
      await expect(witness.testify(sampleContent)).rejects.toThrow(/exceeded maximum allowed size/);
    } finally {
      await server.close();
    }
  });

  it('rejects oversized chunked TSA responses without Content-Length', async () => {
    const server = await startTestServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/timestamp-reply' });
      res.write(Buffer.alloc(600 * 1024, 0x30));
      res.end(Buffer.alloc(600 * 1024, 0x30));
    });
    try {
      const witness = new AbortableTSAWitness(`${server.url}/api/v1/timestamp`);
      await expect(witness.testify(sampleContent)).rejects.toThrow(/exceeded maximum allowed size/);
    } finally {
      await server.close();
    }
  });

  it('rejects invalid timeoutMs values before making a request', async () => {
    const witness = new AbortableTSAWitness('http://127.0.0.1:1/api/v1/timestamp', {
      timeoutMs: 0,
    });
    await expect(witness.testify(sampleContent)).rejects.toThrow(RangeError);
  });

  it('rejects dsseEnvelope bundles that have no signature', async () => {
    const witness = new AbortableTSAWitness('http://127.0.0.1:1/api/v1/timestamp');
    await expect(
      witness.testify({
        $case: 'dsseEnvelope',
        dsseEnvelope: { payload: Buffer.alloc(0), payloadType: 'text/plain', signatures: [] },
      })
    ).rejects.toThrow('Cannot timestamp bundle without a signature.');
  });
});

describe('assertTimestampAuthorityTrustedRoot', () => {
  it('does not throw when the configured TSA matches the bundled trusted root', () => {
    expect(() => assertTimestampAuthorityTrustedRoot()).not.toThrow();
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
    'passes --requested-sso-groups and explicit ~/.ottr paths for %s facilitator',
    async (facilitator, expectedGroup) => {
      const argsFile = path.join(tmpRoot, 'ottr-args.json');
      const certFixture = path.join(tmpRoot, 'minted-cert.pem');
      await fsp.writeFile(
        certFixture,
        createSelfSignedCertificate({ sanUri: `ldap:///${expectedGroup}` }).certPem
      );
      const stubScript = path.join(tmpRoot, 'ottr-stub.cjs');
      await fsp.writeFile(
        stubScript,
        [
          "const fs = require('fs');",
          `fs.writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));`,
          `const certIdx = process.argv.indexOf('--certificate-path');`,
          `const dest = process.argv[certIdx + 1];`,
          `if (!dest.startsWith(${JSON.stringify(tmpRoot)})) throw new Error('unexpected cert dest: ' + dest);`,
          `fs.copyFileSync(${JSON.stringify(certFixture)}, dest);`,
        ].join('\n')
      );
      await fsp.writeFile(
        path.join(tmpRoot, 'bin', 'ottr-cli'),
        `#!/bin/sh\nexec "${process.execPath}" "${stubScript}" "$@"\n`,
        { mode: 0o755 }
      );

      const result = await generateDeviceCertificate(facilitator);
      const expectedCertPath = path.join(tmpRoot, '.ottr', 'device-certificate.pem');
      const expectedKeyPath = path.join(tmpRoot, '.ottr', 'device-certificate-key.pem');

      expect(result).toEqual({
        certPath: expectedCertPath,
        keyPath: expectedKeyPath,
        identity: expectedGroup,
      });
      const capturedArgs = JSON.parse(await fsp.readFile(argsFile, 'utf8'));
      expect(capturedArgs).toEqual([
        'generate',
        'device-certificate',
        '--environment',
        'production',
        '--region',
        'us-east-1',
        '--extended-key-usage=CodeSigningCertificate',
        '--certificate-path',
        expectedCertPath,
        '--private-key-path',
        expectedKeyPath,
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

  it('throws when ottr-cli leaves an expired certificate at ~/.ottr', async () => {
    const ottrDir = path.join(tmpRoot, '.ottr');
    await fsp.mkdir(ottrDir, { recursive: true });
    await fsp.writeFile(
      path.join(ottrDir, 'device-certificate.pem'),
      createSelfSignedCertificate({
        sanUri: 'user:///stale@coinbase.com',
        notBefore: new Date(Date.now() - 120_000),
        notAfter: new Date(Date.now() - 60_000),
      }).certPem
    );
    await fsp.writeFile(path.join(tmpRoot, 'bin', 'ottr-cli'), '#!/bin/sh\nexit 0\n', {
      mode: 0o755,
    });
    await expect(generateDeviceCertificate(undefined)).rejects.toThrow(/expired at/i);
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
