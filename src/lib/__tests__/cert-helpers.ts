import { writeFileSync } from 'fs';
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
