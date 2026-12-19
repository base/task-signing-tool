import { promises as fs, writeFileSync } from 'fs';
import path from 'path';
import forge from 'node-forge';

let cachedKeyPair: forge.pki.rsa.KeyPair | undefined;

function getTestRsaKeyPair(): forge.pki.rsa.KeyPair {
  cachedKeyPair ??= forge.pki.rsa.generateKeyPair(2048);
  return cachedKeyPair;
}

export type SelfSignedCertOptions = {
  sanUri?: string;
  notBefore?: Date;
  notAfter?: Date;
};

// Generates a self-signed RSA-2048 X.509 certificate for tests (node-forge lacks ECDSA P-384).
export function createSelfSignedCertificate(options: SelfSignedCertOptions = {}): {
  keyPem: string;
  certPem: string;
} {
  const keys = getTestRsaKeyPair();
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01';
  cert.validity.notBefore = options.notBefore ?? new Date(Date.now() - 60_000);
  cert.validity.notAfter = options.notAfter ?? new Date(Date.now() + 24 * 60 * 60 * 1000);

  const subject = [{ name: 'commonName', value: 'test-signer' }];
  cert.setSubject(subject);
  cert.setIssuer(subject);
  cert.setExtensions([
    { name: 'basicConstraints', cA: false },
    { name: 'keyUsage', digitalSignature: true },
    {
      name: 'subjectAltName',
      altNames: [
        options.sanUri ? { type: 6, value: options.sanUri } : { type: 2, value: 'test-signer' },
      ],
    },
  ]);
  cert.sign(keys.privateKey, forge.md.sha256.create());

  return {
    keyPem: forge.pki.privateKeyToPem(keys.privateKey),
    certPem: forge.pki.certificateToPem(cert),
  };
}

export function writeSelfSignedCertificate(
  directory: string,
  options: SelfSignedCertOptions = {}
): { keyPath: string; certPath: string } {
  const { keyPem, certPem } = createSelfSignedCertificate(options);
  const keyPath = path.join(directory, 'key.pem');
  const certPath = path.join(directory, 'certificate.pem');
  writeFileSync(keyPath, keyPem);
  writeFileSync(certPath, certPem);
  return { keyPath, certPath };
}

export async function writeOttrMintStub(
  tmpRoot: string,
  options: {
    certPem: string;
    keyPem: string;
    argsFile?: string;
  }
): Promise<void> {
  const binDir = path.join(tmpRoot, 'bin');
  await fs.mkdir(binDir, { recursive: true });
  const certFixture = path.join(tmpRoot, 'minted-cert.pem');
  const keyFixture = path.join(tmpRoot, 'minted-key.pem');
  await fs.writeFile(certFixture, options.certPem);
  await fs.writeFile(keyFixture, options.keyPem);
  const stubScript = path.join(tmpRoot, 'ottr-stub.cjs');
  await fs.writeFile(
    stubScript,
    [
      "const fs = require('fs');",
      ...(options.argsFile
        ? [
            `fs.writeFileSync(${JSON.stringify(options.argsFile)}, JSON.stringify(process.argv.slice(2)));`,
          ]
        : []),
      "const certIdx = process.argv.indexOf('--certificate-path');",
      "const keyIdx = process.argv.indexOf('--private-key-path');",
      `fs.copyFileSync(${JSON.stringify(certFixture)}, process.argv[certIdx + 1]);`,
      `fs.copyFileSync(${JSON.stringify(keyFixture)}, process.argv[keyIdx + 1]);`,
    ].join('\n')
  );
  await fs.writeFile(
    path.join(binDir, 'ottr-cli'),
    `#!/bin/sh\nexec "${process.execPath}" "${stubScript}" "$@"\n`,
    { mode: 0o755 }
  );
}
