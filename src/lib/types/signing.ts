export type HardwareWallet = 'ledger' | 'trezor';

export interface SigningResult {
  success: boolean;
  data?: string;
  signature?: string;
  signer?: string;
  error?: string;
}

// First eip712sign release whose `--trezor` signs typed data correctly: v0.0.15 added `--trezor` with
// the message hash shown on the device, but its base/usbwallet sent the domain chainId as 0.
export const MIN_EIP712SIGN_VERSION = 'v0.0.16';
export const EIP712SIGN_INSTALL_HINT = `make deps (in contract-deployments) or go install github.com/base/eip712sign@${MIN_EIP712SIGN_VERSION}`;
export const EIP712SIGN_NOT_FOUND_ERROR =
  'eip712sign binary not found. Ensure it is installed and on PATH or GOPATH/bin.';
