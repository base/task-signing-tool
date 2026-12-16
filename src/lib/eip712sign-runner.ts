import { existsSync } from 'fs';
import { homedir } from 'os';
import { delimiter, join } from 'path';
import { getAddress, keccak256, recoverAddress, type Hex } from 'viem';
import { isAbortError } from './abort';
import { buildSubprocessEnv, CommandTimeoutError, runCommand, tailOutput } from './subprocess';
import { EIP712SIGN_NOT_FOUND_ERROR, type SigningResult } from './types/signing';

// Generous: the signer reviews hashes or SafeTx fields on the device before confirming.
export const SIGN_TIMEOUT_MS = 5 * 60 * 1000;

const NON_NEGATIVE_INT_PATTERN = /^\d+$/;

export function buildHdPath(accountIndex: number): string {
  const normalized = String(accountIndex);
  if (
    !Number.isSafeInteger(accountIndex) ||
    accountIndex < 0 ||
    !NON_NEGATIVE_INT_PATTERN.test(normalized)
  ) {
    throw new Error('Invalid account index: must be a non-negative integer');
  }
  return `m/44'/60'/${normalized}'/0/0`;
}

export type RunResult =
  | { success: true; stdout: string }
  | {
      success: false;
      stdout: string;
      stderr: string;
      timedOut: boolean;
      aborted: boolean;
      notFound: boolean;
    };

export interface ParsedEip712signOutput {
  data: Hex;
  signer: string;
  signature: Hex;
}

export interface SignWithEip712signOptions {
  args: string[];
  expectedData: Hex;
  deviceName: string;
  mapError: (stderr: string) => string;
  formatRecoveryMismatch?: (recovered: string, expected: string) => string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

function isEnoentError(err: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = err;
  while (typeof current === 'object' && current !== null && !seen.has(current)) {
    seen.add(current);
    if ((current as NodeJS.ErrnoException).code === 'ENOENT') {
      return true;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

export function getEip712SignPath(): string {
  if (process.env.GOPATH) {
    for (const root of process.env.GOPATH.split(delimiter)) {
      if (!root) continue;
      const candidate = join(root, 'bin', 'eip712sign');
      if (existsSync(candidate)) {
        return candidate;
      }
    }
  }

  const defaultPath = join(homedir(), 'go', 'bin', 'eip712sign');
  if (existsSync(defaultPath)) {
    return defaultPath;
  }

  return 'eip712sign';
}

export async function runEip712sign(
  args: string[],
  options?: { timeoutMs?: number; signal?: AbortSignal }
): Promise<RunResult> {
  try {
    const result = await runCommand({
      command: getEip712SignPath(),
      args,
      cwd: process.cwd(),
      timeoutMs: options?.timeoutMs ?? SIGN_TIMEOUT_MS,
      env: buildSubprocessEnv(),
      signal: options?.signal,
    });
    if (result.code === 0) {
      return { success: true, stdout: result.stdout };
    }
    const fallbackError = result.signal
      ? `eip712sign terminated by signal ${result.signal}`
      : `eip712sign exited with code ${result.code}`;
    return {
      success: false,
      stdout: result.stdout,
      stderr: result.stderr.trim() || fallbackError,
      timedOut: false,
      aborted: false,
      notFound: false,
    };
  } catch (err) {
    if (isAbortError(err)) {
      return {
        success: false,
        stdout: '',
        stderr: err instanceof Error ? err.message : 'Signing aborted',
        timedOut: false,
        aborted: true,
        notFound: false,
      };
    }
    if (err instanceof CommandTimeoutError) {
      return {
        success: false,
        stdout: '',
        stderr: err.message,
        timedOut: true,
        aborted: false,
        notFound: false,
      };
    }
    if (isEnoentError(err)) {
      return {
        success: false,
        stdout: '',
        stderr: err instanceof Error ? err.message : 'ENOENT',
        timedOut: false,
        aborted: false,
        notFound: true,
      };
    }
    return {
      success: false,
      stdout: '',
      stderr: err instanceof Error ? err.message : String(err),
      timedOut: false,
      aborted: false,
      notFound: false,
    };
  }
}

export function parseEip712signOutput(stdout?: string): ParsedEip712signOutput | null {
  const data = stdout?.match(/^Data:\s*(0x1901[a-fA-F0-9]{128})\s*$/m)?.[1];
  const signer = stdout?.match(/^Signer:\s*(0x[a-fA-F0-9]{40})\s*$/m)?.[1];
  const raw = stdout?.match(/^Signature:\s*(?:0x)?([a-fA-F0-9]{130})\s*$/m)?.[1];
  if (!data || !signer || !raw) return null;

  // Safe treats v = 0/1 as other signature types, so normalize device v = 0/1 to ECDSA 27/28.
  const v = parseInt(raw.slice(128), 16);
  const normalizedV = v < 27 ? v + 27 : v;
  if (normalizedV !== 27 && normalizedV !== 28) return null;
  const signature = `0x${raw.slice(0, 128)}${normalizedV.toString(16)}` as Hex;

  return { data: data as Hex, signer, signature };
}

/**
 * Runs `eip712sign`, parses and normalizes its output, confirms it signed `expectedData`,
 * and verifies that the signature recovers to the reported signer.
 */
export async function signWithEip712sign(
  options: SignWithEip712signOptions
): Promise<SigningResult> {
  const { args, expectedData, deviceName, mapError, formatRecoveryMismatch, timeoutMs, signal } =
    options;

  try {
    const result = await runEip712sign(args, { timeoutMs, signal });
    if (!result.success) {
      if (result.notFound || /command not found/i.test(result.stderr)) {
        return { success: false, error: EIP712SIGN_NOT_FOUND_ERROR };
      }
      if (result.aborted) {
        return { success: false, error: `${deviceName} signing was cancelled` };
      }
      if (result.timedOut) {
        return {
          success: false,
          error: `Timed out waiting for confirmation on the ${deviceName} device`,
        };
      }
      return { success: false, error: tailOutput(mapError(result.stderr)) };
    }

    const parsed = parseEip712signOutput(result.stdout);
    if (!parsed) {
      return {
        success: false,
        error: `Could not extract signature from eip712sign output. Output was: ${tailOutput(result.stdout)}`,
      };
    }

    if (parsed.data.toLowerCase() !== expectedData.toLowerCase()) {
      return {
        success: false,
        error: `eip712sign signed ${parsed.data}, expected ${expectedData}`,
      };
    }

    const recovered = await recoverAddress({
      hash: keccak256(expectedData),
      signature: parsed.signature,
    });
    const expectedSigner = getAddress(parsed.signer);
    if (getAddress(recovered) !== expectedSigner) {
      return {
        success: false,
        error: formatRecoveryMismatch
          ? formatRecoveryMismatch(recovered, expectedSigner)
          : `${deviceName} signature recovers to ${recovered}, expected ${expectedSigner}`,
      };
    }

    return {
      success: true,
      data: expectedData,
      signer: expectedSigner,
      signature: parsed.signature.slice(2),
    };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : `Unknown error during ${deviceName} signing`,
    };
  }
}
