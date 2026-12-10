import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import { buildHdPath, type SignWithEip712signOptions } from '../eip712sign-runner';
import { hashSafeTxTypedData, toEip712Json, type SafeTxTypedData } from '../safe-typed-data';
import { MIN_EIP712SIGN_VERSION, type SigningResult } from '../types/signing';

const mockSignWithEip712sign =
  jest.fn<(options: SignWithEip712signOptions) => Promise<SigningResult>>();

jest.unstable_mockModule('../eip712sign-runner', () => ({
  buildHdPath,
  signWithEip712sign: mockSignWithEip712sign,
}));

const { signSafeTxWithTrezor, mapTrezorError } = await import('../trezor-signing');

const ZERO = '0x0000000000000000000000000000000000000000';

const typedData: SafeTxTypedData = {
  domain: { chainId: '8453', verifyingContract: '0x9855054731540A48b28990B63DcF4f33d8AE46A1' },
  message: {
    to: '0xcA11bde05977b3631167028862bE2a173976CA11',
    value: '0',
    data: '0x1234',
    operation: 1,
    safeTxGas: '0',
    baseGas: '0',
    gasPrice: '0',
    gasToken: ZERO,
    refundReceiver: ZERO,
    nonce: '7',
  },
};

describe('signSafeTxWithTrezor', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSignWithEip712sign.mockResolvedValue({
      success: true,
      data: '0x1901' + 'aa'.repeat(64),
      signer: '0x' + '1'.repeat(40),
      signature: 'ab'.repeat(64) + '1b',
    });
  });

  it('delegates to signWithEip712sign with Trezor args, expectedData, signal, and recovery formatter', async () => {
    const controller = new AbortController();
    const { domainHash, messageHash } = hashSafeTxTypedData(typedData);
    const expectedData = `0x1901${domainHash.slice(2)}${messageHash.slice(2)}`;

    const res = await signSafeTxWithTrezor({
      typedData,
      accountIndex: 3,
      signal: controller.signal,
    });

    expect(res.success).toBe(true);
    expect(mockSignWithEip712sign).toHaveBeenCalledTimes(1);
    const call = mockSignWithEip712sign.mock.calls[0][0];
    expect(call.args.slice(0, 4)).toEqual(['--trezor', '--hd-paths', "m/44'/60'/3'/0/0", '--data']);
    expect(JSON.parse(call.args[4])).toEqual(toEip712Json(typedData));
    expect(call.expectedData).toBe(expectedData);
    expect(call.deviceName).toBe('Trezor');
    expect(call.mapError).toBe(mapTrezorError);
    expect(call.signal).toBe(controller.signal);
    expect(call.formatRecoveryMismatch?.('0xaaa', '0xbbb')).toMatch(
      new RegExp(`recovers to 0xaaa, expected 0xbbb.*older than ${MIN_EIP712SIGN_VERSION}`)
    );
  });

  it('returns an error result instead of throwing if typedData cannot be hashed', async () => {
    const badTypedData = {
      ...typedData,
      message: { ...typedData.message, value: 'not-a-uint' },
    } as SafeTxTypedData;

    const res = await signSafeTxWithTrezor({ typedData: badTypedData });

    expect(res.success).toBe(false);
    expect(res.error).toBeTruthy();
    expect(mockSignWithEip712sign).not.toHaveBeenCalled();
  });

  it.each([-1, 1.5, 1e21])(
    'rejects invalid accountIndex (%p) without running eip712sign',
    async badIndex => {
      const res = await signSafeTxWithTrezor({ typedData, accountIndex: badIndex });

      expect(res.success).toBe(false);
      expect(res.error).toMatch(/Invalid account index/);
      expect(mockSignWithEip712sign).not.toHaveBeenCalled();
    }
  );
});

describe('mapTrezorError', () => {
  it.each([
    ['flag provided but not defined: -trezor', /eip712sign is too old.*v0\.0\.16/],
    ['trezor: typed data signing requires firmware v2.9.1 or newer', /firmware 2\.9\.1/],
    [
      'Error creating signer: no hardware wallets found, please connect your device',
      /No Trezor found/,
    ],
    ['LIBUSB_ERROR_ACCESS', /Close Trezor Suite/],
    ['Error signing data: trezor: Message hash mismatch', /different message hash.*Do not retry/],
    [
      'error opening device: trezor: expected reply types [Success], got Features',
      /Unplug and reconnect/,
    ],
    [
      '2026/10/21 10:00:00 Error signing data: trezor: Action cancelled by user',
      /cancelled on the Trezor/,
    ],
    ['something else', /^something else$/],
    ['   ', /Unknown error during Trezor signing/],
    [undefined, /Unknown error during Trezor signing/],
  ])('%p', (stderr, expected) => {
    expect(mapTrezorError(stderr)).toMatch(expected);
  });
});
