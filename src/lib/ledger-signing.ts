import type { Hex } from 'viem';
import { buildHdPath, signWithEip712sign } from './eip712sign-runner';
import type { SigningResult } from './types/signing';

export interface LedgerSigningOptions {
  domainHash: string;
  messageHash: string;
  ledgerAccount?: number;
  signal?: AbortSignal;
}

export type LedgerSigningResult = SigningResult;

const HASH_PATTERN = /^0x[a-fA-F0-9]{64}$/;

export async function signDomainAndMessageHash(
  options: LedgerSigningOptions
): Promise<LedgerSigningResult> {
  const { domainHash, messageHash, ledgerAccount = 0, signal } = options;

  if (!HASH_PATTERN.test(domainHash)) {
    return {
      success: false,
      error: 'LedgerSigningLib::signDomainAndMessageHash: Invalid domain hash format',
    };
  }
  if (!HASH_PATTERN.test(messageHash)) {
    return {
      success: false,
      error: 'LedgerSigningLib::signDomainAndMessageHash: Invalid message hash format',
    };
  }

  let hdPath: string;
  try {
    hdPath = buildHdPath(ledgerAccount);
  } catch (error) {
    return {
      success: false,
      error:
        error instanceof Error
          ? `LedgerSigningLib::signDomainAndMessageHash: ${error.message}`
          : 'LedgerSigningLib::signDomainAndMessageHash: Invalid account index',
    };
  }
  const dataToSign = `0x1901${domainHash.slice(2)}${messageHash.slice(2)}` as Hex;

  return signWithEip712sign({
    args: ['--ledger', '--hd-paths', hdPath, '--data', dataToSign],
    expectedData: dataToSign,
    deviceName: 'Ledger',
    mapError: mapLedgerError,
    signal,
  });
}

export function mapLedgerError(stderr?: string): string {
  const fallback = 'Unknown error during Ledger signing';

  if (!stderr) {
    return fallback;
  }

  if (/reply lacks public key entry/i.test(stderr)) {
    return 'Please unlock your Ledger device and open the Ethereum app';
  }

  if (/no hardware wallets found/i.test(stderr)) {
    return 'No Ledger found. Connect and unlock your Ledger via USB, and open the Ethereum app.';
  }

  if (/user denied/i.test(stderr)) {
    return 'Transaction was denied on the Ledger device';
  }

  const trimmed = stderr.trim();
  return trimmed.length > 0 ? trimmed : fallback;
}
