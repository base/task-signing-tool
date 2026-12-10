import type { Hex } from 'viem';
import { buildHdPath, signWithEip712sign } from './eip712sign-runner';
import { hashSafeTxTypedData, toEip712Json, type SafeTxTypedData } from './safe-typed-data';
import { MIN_EIP712SIGN_VERSION, type SigningResult } from './types/signing';

export interface TrezorSigningOptions {
  typedData: SafeTxTypedData;
  accountIndex?: number;
  signal?: AbortSignal;
}

/**
 * Signs a SafeTx on a Trezor with `eip712sign --trezor`, the same binary used for Ledger.
 *
 * The device receives the full typed data, shows each SafeTx field, and asks the signer to confirm
 * the message hash (firmware 2.9.1+). The result is bound to the hashes the signer validated.
 */
export async function signSafeTxWithTrezor(options: TrezorSigningOptions): Promise<SigningResult> {
  const { typedData, accountIndex = 0, signal } = options;
  let hdPath: string;
  let dataToSign: Hex;
  let serializedTypedData: string;
  try {
    hdPath = buildHdPath(accountIndex);
    const { domainHash, messageHash } = hashSafeTxTypedData(typedData);
    dataToSign = `0x1901${domainHash.slice(2)}${messageHash.slice(2)}` as Hex;
    serializedTypedData = JSON.stringify(toEip712Json(typedData));
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error during Trezor signing',
    };
  }

  return signWithEip712sign({
    args: ['--trezor', '--hd-paths', hdPath, '--data', serializedTypedData],
    expectedData: dataToSign,
    deviceName: 'Trezor',
    mapError: mapTrezorError,
    formatRecoveryMismatch: (recovered, expected) =>
      `Trezor signature recovers to ${recovered}, expected ${expected}. eip712sign older than ${MIN_EIP712SIGN_VERSION} signs the wrong domain on a Trezor; run \`make deps\` in contract-deployments to update it.`,
    signal,
  });
}

export function mapTrezorError(stderr?: string): string {
  const fallback = 'Unknown error during Trezor signing';
  if (!stderr) return fallback;

  if (/flag provided but not defined: -trezor/i.test(stderr)) {
    return `eip712sign is too old for Trezor. Install ${MIN_EIP712SIGN_VERSION} or newer: run \`make deps\` in contract-deployments, or \`go install github.com/base/eip712sign@${MIN_EIP712SIGN_VERSION}\`.`;
  }
  if (/requires firmware v2\.9\.1/i.test(stderr)) {
    return 'Trezor firmware 2.9.1 or newer is required. Update it in Trezor Suite, then close Trezor Suite and try again.';
  }
  if (/no hardware wallets found|error starting trezor/i.test(stderr)) {
    return 'No Trezor found. Connect and unlock your Trezor, and close Trezor Suite (it holds the device).';
  }
  if (/message hash mismatch/i.test(stderr)) {
    return 'The Trezor computed a different message hash from the one being signed, so it refused to sign. Do not retry: report this with the SafeTx fields the device showed.';
  }
  if (/expected reply types/i.test(stderr)) {
    return 'The Trezor connection is out of sync after a failed attempt. Unplug and reconnect the Trezor, then try again.';
  }
  if (/cancel/i.test(stderr)) {
    return 'Signing was cancelled on the Trezor device';
  }
  if (/LIBUSB_ERROR|access denied|busy|in use/i.test(stderr)) {
    return 'The Trezor is in use by another application. Close Trezor Suite, unplug and reconnect the Trezor, and try again.';
  }

  const trimmed = stderr.trim();
  return trimmed.length > 0 ? trimmed : fallback;
}
