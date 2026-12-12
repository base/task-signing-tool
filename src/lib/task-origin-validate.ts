import * as tar from 'tar';
import os from 'os';
import path from 'path';
import fs from 'fs/promises';
import { X509Certificate } from 'crypto';
import { Verifier, toTrustMaterial, toSignedEntity } from '@sigstore/verify';
import { bundleFromJSON } from '@sigstore/bundle';
import trustedRoot from './config/trusted-root.json';
import type { TaskOriginRole } from './types';
import {
  assertNoSymlinksWithinDir,
  assertRealPathWithinDir,
  assertWithinDir,
} from './path-validation';

export type TaskOriginVerifyOptions = {
  taskFolderPath: string;
  signatureFile: string;
  commonName: string;
  role: TaskOriginRole;
  allowedDir?: string;
};

export type TarballSignatureVerifyOptions = {
  tarball: Buffer;
  signatureFile: string;
  commonName: string;
  role: TaskOriginRole;
  allowedDir?: string;
};

export function getURIPrefix(role: TaskOriginRole): string {
  // Task creators use user:/// prefix, facilitators use ldap:/// prefix
  return role === 'taskCreator' ? 'user:///' : 'ldap:///';
}

async function validateTaskFolderPath(
  taskFolderPath: string,
  allowedDir?: string
): Promise<{ resolvedTaskFolderPath: string; resolvedAllowedDir?: string }> {
  const normalizedTaskFolderPath = allowedDir
    ? await assertNoSymlinksWithinDir(taskFolderPath, allowedDir)
    : path.resolve(taskFolderPath);

  let taskFolderStat;
  try {
    taskFolderStat = await fs.lstat(normalizedTaskFolderPath);
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      throw new Error(`Task folder path does not exist: ${taskFolderPath}`);
    }
    throw error;
  }

  if (taskFolderStat.isSymbolicLink()) {
    throw new Error(`Symbolic links are not allowed as task folder: ${taskFolderPath}`);
  }
  if (!taskFolderStat.isDirectory()) {
    throw new Error(`Task folder path exists but is not a directory: ${taskFolderPath}`);
  }

  if (allowedDir) {
    const resolvedAllowedDir = await fs.realpath(allowedDir);
    const resolvedTaskFolderPath = assertWithinDir(
      await fs.realpath(normalizedTaskFolderPath),
      resolvedAllowedDir
    );
    return { resolvedTaskFolderPath, resolvedAllowedDir };
  }

  return { resolvedTaskFolderPath: normalizedTaskFolderPath };
}

async function validateSignatureFilePath(
  signatureFile: string,
  allowedDir?: string
): Promise<string> {
  const normalizedSignatureFile = allowedDir
    ? await assertNoSymlinksWithinDir(signatureFile, allowedDir)
    : path.resolve(signatureFile);

  let sigStats;
  try {
    sigStats = await fs.lstat(normalizedSignatureFile);
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      throw new Error(`Signature file does not exist: ${signatureFile}`);
    }
    throw error;
  }

  if (sigStats.isSymbolicLink()) {
    throw new Error(`Symbolic links are not allowed for signature file: ${signatureFile}`);
  }
  if (!sigStats.isFile()) {
    throw new Error(`Signature path exists but is not a file: ${signatureFile}`);
  }

  if (allowedDir) {
    return assertRealPathWithinDir(normalizedSignatureFile, allowedDir);
  }

  return normalizedSignatureFile;
}

async function getAllFilesRecursively(
  dir: string,
  baseDir: string = dir,
  resolvedAllowedDir?: string
): Promise<string[]> {
  if (resolvedAllowedDir) {
    assertWithinDir(dir, resolvedAllowedDir);
  }

  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files: string[] = [];

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    const relativePath = path.relative(baseDir, fullPath);
    if (entry.isSymbolicLink()) {
      throw new Error(`Symbolic links are not allowed in task folder: ${relativePath}`);
    }
    if (entry.isDirectory()) {
      files.push(...(await getAllFilesRecursively(fullPath, baseDir, resolvedAllowedDir)));
    } else if (entry.isFile()) {
      files.push(relativePath);
    } else {
      // Handle filesystems where readdir returns DT_UNKNOWN, or reject non-regular entries.
      const stat = await fs.lstat(fullPath);
      if (stat.isSymbolicLink()) {
        throw new Error(`Symbolic links are not allowed in task folder: ${relativePath}`);
      }
      if (stat.isDirectory()) {
        files.push(...(await getAllFilesRecursively(fullPath, baseDir, resolvedAllowedDir)));
      } else if (stat.isFile()) {
        files.push(relativePath);
      } else {
        throw new Error(`Unsupported file entry in task folder: ${relativePath}`);
      }
    }
  }

  return files;
}

async function packValidatedTaskFolder(
  resolvedTaskFolderPath: string,
  resolvedAllowedDir?: string
): Promise<Buffer> {
  // Check if lib/ folder exists for reproducibility
  const libPath = path.join(resolvedTaskFolderPath, 'lib');
  if (resolvedAllowedDir) {
    assertWithinDir(libPath, resolvedAllowedDir);
  }
  try {
    const libStats = await fs.lstat(libPath);
    if (!libStats.isDirectory()) {
      console.warn(
        '⚠️  Warning: lib/ exists but is not a directory. This may affect tarball reproducibility.'
      );
    }
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      console.warn(
        '⚠️  Warning: lib/ folder not found. Tarball signatures may not match if dependencies are missing.'
      );
    }
  }

  // Get all files and sort them alphabetically for deterministic ordering
  const files = await getAllFilesRecursively(
    resolvedTaskFolderPath,
    resolvedTaskFolderPath,
    resolvedAllowedDir
  );
  const sortedFiles = files.sort();

  const chunks: Uint8Array[] = [];
  const stream = tar.create(
    {
      portable: true,
      mtime: new Date(0),
      strict: true,
      cwd: resolvedTaskFolderPath,
    },
    sortedFiles
  );
  for await (const chunk of stream) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    chunks.push(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
  }
  return Buffer.concat(chunks);
}

export async function buildDeterministicTarballBuffer(
  taskFolderPath: string,
  allowedDir?: string
): Promise<Buffer> {
  const { resolvedTaskFolderPath, resolvedAllowedDir } = await validateTaskFolderPath(
    taskFolderPath,
    allowedDir
  );
  return packValidatedTaskFolder(resolvedTaskFolderPath, resolvedAllowedDir);
}

export async function createDeterministicTarball(
  taskFolderPath: string,
  allowedDir?: string
): Promise<string> {
  const buffer = await buildDeterministicTarballBuffer(taskFolderPath, allowedDir);
  const folderName = path.basename(path.resolve(taskFolderPath)) || 'task';
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'task-origin-'));
  const tarballPath = path.join(tempDir, `${folderName}.tar`);
  try {
    await fs.writeFile(
      tarballPath,
      new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
    );
    return tarballPath;
  } catch (error) {
    await fs.rm(tempDir, { recursive: true, force: true });
    throw error;
  }
}

async function validateNormalizedSignatureWithTarball(
  normalizedSignatureFile: string,
  displaySignatureFile: string,
  tarball: Buffer,
  commonName: string,
  role: TaskOriginRole
): Promise<void> {
  // Extract the bundle containing both the signature and certificate chain
  console.log(`  Signature: ${displaySignatureFile}`);
  const bundleSigJSON = JSON.parse(await fs.readFile(normalizedSignatureFile, 'utf8'));
  const bundleSig = bundleFromJSON(bundleSigJSON);
  // Extract the deployment-specific intermediate CA from bundle
  // Bundle structure: [0]=leaf, [1]=runtime intermediate, [2]=static intermediate, [3]=root
  // Trusted root has: [static intermediate, root]
  // We need to inject [1] (runtime intermediate) to build the complete chain
  const bundleCerts =
    bundleSig.verificationMaterial?.content?.$case === 'x509CertificateChain'
      ? bundleSig.verificationMaterial.content.x509CertificateChain.certificates
      : [];

  // Extract the runtime intermediate (cert [1]) and root (cert [3]) - keep as Buffers
  const runtimeIntermediate = bundleCerts[1] ? { rawBytes: bundleCerts[1].rawBytes } : null;
  const rootCert = bundleCerts[3] ? { rawBytes: bundleCerts[3].rawBytes } : null;

  // The pinning below assumes the bundle carries the full cert chain. Fails early if this
  // assumption is not met.
  if (!runtimeIntermediate || !rootCert) {
    throw new Error(
      'Invalid signature bundle: certificate chain must contain a runtime intermediate and root'
    );
  }

  // Prepare trust material with:
  // 1. Date strings converted to Date objects (required for filtering)
  // 2. Runtime intermediate CA injected into certificate chain
  const normalizedTrustedRoot = {
    ...trustedRoot,
    tlogs: trustedRoot.tlogs || [],
    ctlogs: trustedRoot.ctlogs || [],
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    certificateAuthorities: trustedRoot.certificateAuthorities?.map((ca: any) => {
      // Convert base64 strings to Buffers for all certificates
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const baseCerts = ca.certChain.certificates.map((cert: any) => ({
        rawBytes: Buffer.from(cert.rawBytes, 'base64'),
      }));

      // Build the certificate chain: base certs + runtime intermediate + root.
      const staticInter = new X509Certificate(baseCerts[0].rawBytes);
      const certChain = [...baseCerts];

      // Only inject bundle CAs if they verify against the pinned static intermediate.
      const root = new X509Certificate(new Uint8Array(rootCert.rawBytes));
      if (root.ca && staticInter.verify(root.publicKey)) {
        const runtime = new X509Certificate(new Uint8Array(runtimeIntermediate.rawBytes));
        if (runtime.ca && runtime.verify(staticInter.publicKey)) {
          certChain.push(runtimeIntermediate);
          certChain.push(rootCert);
        }
      }

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const normalized: any = {
        subject: ca.subject,
        certChain: {
          certificates: certChain,
        },
        validFor: {
          start: ca.validFor?.start ? new Date(ca.validFor.start) : undefined,
          end: ca.validFor?.end ? new Date(ca.validFor.end) : undefined,
        },
      };
      if (ca.uri) normalized.uri = ca.uri;
      return normalized;
    }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    timestampAuthorities: trustedRoot.timestampAuthorities?.map((tsa: any) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const normalized: any = {
        subject: tsa.subject,
        uri: tsa.uri,
        certChain: {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          certificates: tsa.certChain.certificates.map((cert: any) => ({
            rawBytes: Buffer.from(cert.rawBytes, 'base64'),
          })),
        },
        validFor: {
          start: tsa.validFor?.start ? new Date(tsa.validFor.start) : undefined,
          end: tsa.validFor?.end ? new Date(tsa.validFor.end) : undefined,
        },
      };
      return normalized;
    }),
  };

  // Create trust material from the custom trusted root
  const trustMaterial = toTrustMaterial(normalizedTrustedRoot);

  // Configure verifier options
  const verifierOptions = {
    tsaThreshold: 1, // Require TSA timestamp verification
    ctlogThreshold: 0, // No CT logs for custom CA
    tlogThreshold: 0, // No transparency logs for custom CA
  };

  // Create the verifier with custom trust material
  const verifier = new Verifier(trustMaterial, verifierOptions);

  // Convert bundle to signed entity for verification
  const signedEntity = toSignedEntity(bundleSig, tarball); // tarball is already a Buffer

  const uriPrefix = getURIPrefix(role);
  const expectedSubjectAlternativeName = `${uriPrefix}${commonName}`;

  // Define the verification policy with the expected subject alternative name.
  const verificationPolicy = {
    subjectAlternativeName: expectedSubjectAlternativeName,
  };

  // Verify the signature. @sigstore/verify validates the certificate chain,
  // signature, and timestamp, checks the certificate identity against the policy, and
  // returns the signer whose identity is extracted from the verified leaf certificate.
  let signer;
  try {
    console.log('  Performing verification...');
    signer = verifier.verify(signedEntity, verificationPolicy);
  } catch (error: unknown) {
    throw new Error(`Validation failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  // @sigstore/verify matches the policy Subject Alternative Name as a regular
  // expression, so the policy check above also accepts prefixes and wildcards of
  // the identity. We add this guardrail to require an exact match.
  const actualSubjectAlternativeName = signer.identity?.subjectAlternativeName;
  if (actualSubjectAlternativeName !== expectedSubjectAlternativeName) {
    throw new Error(
      `❌ Verification failed: certificate identity error, expected ${expectedSubjectAlternativeName} but received ${actualSubjectAlternativeName ?? 'undefined'}`
    );
  }

  console.log('✅ Verification successful!');
}

export async function verifyTarballSignature(
  options: TarballSignatureVerifyOptions
): Promise<void> {
  const { tarball, signatureFile, commonName, role, allowedDir } = options;
  if (!signatureFile || !commonName || !role) {
    throw new Error('Signature file, commonName, and role are required');
  }
  const normalizedSignatureFile = await validateSignatureFilePath(signatureFile, allowedDir);
  await validateNormalizedSignatureWithTarball(
    normalizedSignatureFile,
    signatureFile,
    tarball,
    commonName,
    role
  );
}

export async function buildAndValidateSignature(options: TaskOriginVerifyOptions): Promise<void> {
  const { taskFolderPath, signatureFile, commonName, role, allowedDir } = options;
  console.log(`  Task folder: ${taskFolderPath}`);

  const resolvedSignatureFile = await validateSignatureFilePath(signatureFile, allowedDir);
  const { resolvedTaskFolderPath, resolvedAllowedDir } = await validateTaskFolderPath(
    taskFolderPath,
    allowedDir
  );
  const tarball = await packValidatedTaskFolder(resolvedTaskFolderPath, resolvedAllowedDir);
  await validateNormalizedSignatureWithTarball(
    resolvedSignatureFile,
    signatureFile,
    tarball,
    commonName,
    role
  );
}

export async function verifyTaskOrigin(options: TaskOriginVerifyOptions): Promise<void> {
  const { taskFolderPath, signatureFile, commonName, role, allowedDir } = options;
  if (!taskFolderPath || !signatureFile || !commonName || !role) {
    throw new Error('Task folder path, signature file, commonName, and role are required');
  }

  const { resolvedTaskFolderPath, resolvedAllowedDir } = await validateTaskFolderPath(
    taskFolderPath,
    allowedDir
  );
  const resolvedSignatureFile = await validateSignatureFilePath(signatureFile, allowedDir);

  try {
    console.log(`  Task folder: ${taskFolderPath}`);
    const tarball = await packValidatedTaskFolder(resolvedTaskFolderPath, resolvedAllowedDir);
    await validateNormalizedSignatureWithTarball(
      resolvedSignatureFile,
      signatureFile,
      tarball,
      commonName,
      role
    );
  } catch (error) {
    console.error('❌ Verification failed:', error);
    throw error;
  }
}
