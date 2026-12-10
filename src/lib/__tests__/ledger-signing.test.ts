import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import { buildHdPath, type SignWithEip712signOptions } from '../eip712sign-runner';
import type { SigningResult } from '../types/signing';

const mockSignWithEip712sign =
  jest.fn<(options: SignWithEip712signOptions) => Promise<SigningResult>>();

jest.unstable_mockModule('../eip712sign-runner', () => ({
  buildHdPath,
  signWithEip712sign: mockSignWithEip712sign,
}));

const { signDomainAndMessageHash, mapLedgerError } = await import('../ledger-signing');

const DOMAIN_HASH = '0x' + '11'.repeat(32);
const MESSAGE_HASH = '0x' + '22'.repeat(32);
const EXPECTED_DATA = `0x1901${'11'.repeat(32)}${'22'.repeat(32)}` as `0x${string}`;

describe('signDomainAndMessageHash', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSignWithEip712sign.mockResolvedValue({
      success: true,
      data: EXPECTED_DATA,
      signer: '0x' + '1'.repeat(40),
      signature: 'ab'.repeat(64) + '1b',
    });
  });

  it('delegates to signWithEip712sign with Ledger args, expectedData, and AbortSignal', async () => {
    const controller = new AbortController();

    const res = await signDomainAndMessageHash({
      domainHash: DOMAIN_HASH,
      messageHash: MESSAGE_HASH,
      ledgerAccount: 3,
      signal: controller.signal,
    });

    expect(res.success).toBe(true);
    expect(mockSignWithEip712sign).toHaveBeenCalledWith({
      args: ['--ledger', '--hd-paths', "m/44'/60'/3'/0/0", '--data', EXPECTED_DATA],
      expectedData: EXPECTED_DATA,
      deviceName: 'Ledger',
      mapError: mapLedgerError,
      signal: controller.signal,
    });
  });

  it('defaults ledgerAccount to 0', async () => {
    await signDomainAndMessageHash({
      domainHash: DOMAIN_HASH,
      messageHash: MESSAGE_HASH,
    });

    expect(mockSignWithEip712sign.mock.calls[0][0].args.slice(0, 3)).toEqual([
      '--ledger',
      '--hd-paths',
      "m/44'/60'/0'/0/0",
    ]);
  });

  it.each([
    ['missing 0x prefix', '11'.repeat(32), MESSAGE_HASH, /Invalid domain hash/],
    ['short hash', '0x' + '11'.repeat(31), MESSAGE_HASH, /Invalid domain hash/],
    [
      'non-hex characters in domainHash',
      '0x' + 'zz'.repeat(32),
      MESSAGE_HASH,
      /Invalid domain hash/,
    ],
    [
      'non-hex characters in messageHash',
      DOMAIN_HASH,
      '0x' + 'gg'.repeat(32),
      /Invalid message hash/,
    ],
  ])(
    'rejects invalid hash input (%s) without running eip712sign',
    async (_label, domainHash, messageHash, pattern) => {
      const res = await signDomainAndMessageHash({ domainHash, messageHash });

      expect(res.success).toBe(false);
      expect(res.error).toMatch(pattern);
      expect(mockSignWithEip712sign).not.toHaveBeenCalled();
    }
  );

  it.each([-1, 1.5, Number.NaN, 1e21])(
    'rejects invalid ledgerAccount (%p) without running eip712sign',
    async badAccount => {
      const res = await signDomainAndMessageHash({
        domainHash: DOMAIN_HASH,
        messageHash: MESSAGE_HASH,
        ledgerAccount: badAccount,
      });

      expect(res.success).toBe(false);
      expect(res.error).toMatch(/Invalid account index/);
      expect(mockSignWithEip712sign).not.toHaveBeenCalled();
    }
  );
});

describe('mapLedgerError', () => {
  it.each([
    ['reply lacks public key entry', /unlock your Ledger device/],
    [
      'Error creating signer: no hardware wallets found, please connect your device',
      /No Ledger found/,
    ],
    ['Error signing data: user denied transaction', /denied on the Ledger/],
    ['HID device not found', /^HID device not found$/],
    ['something else', /^something else$/],
    ['   ', /Unknown error during Ledger signing/],
    [undefined, /Unknown error during Ledger signing/],
  ])('%p', (stderr, expected) => {
    expect(mapLedgerError(stderr)).toMatch(expected);
  });
});
