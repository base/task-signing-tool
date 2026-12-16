import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { delimiter, join } from 'path';
import { getAddress, keccak256, serializeSignature, type Hex } from 'viem';
import { privateKeyToAccount, sign } from 'viem/accounts';
import { createAbortError } from '../abort';
import {
  buildSubprocessEnv,
  CommandTimeoutError,
  tailOutput,
  type RunCommandOptions,
  type RunCommandResult,
} from '../subprocess';
import { EIP712SIGN_NOT_FOUND_ERROR } from '../types/signing';

const mockRunCommand = jest.fn<(options: RunCommandOptions) => Promise<RunCommandResult>>();
const mockExistsSync = jest.fn<(path: string) => boolean>();
const mockHomedir = jest.fn<() => string>();

jest.unstable_mockModule('../subprocess', () => ({
  buildSubprocessEnv,
  CommandTimeoutError,
  runCommand: mockRunCommand,
  tailOutput,
}));

jest.unstable_mockModule('fs', () => ({
  existsSync: mockExistsSync,
}));

jest.unstable_mockModule('os', () => ({
  homedir: mockHomedir,
}));

const {
  SIGN_TIMEOUT_MS,
  buildHdPath,
  getEip712SignPath,
  parseEip712signOutput,
  runEip712sign,
  signWithEip712sign,
} = await import('../eip712sign-runner');

const PRIVATE_KEY = ('0x' + '11'.repeat(32)) as Hex;
const account = privateKeyToAccount(PRIVATE_KEY);
const DOMAIN_HASH = ('0x' + 'aa'.repeat(32)) as Hex;
const MESSAGE_HASH = ('0x' + 'bb'.repeat(32)) as Hex;
const EXPECTED_DATA = `0x1901${DOMAIN_HASH.slice(2)}${MESSAGE_HASH.slice(2)}` as Hex;

function okResult(stdout: string): RunCommandResult {
  return {
    stdout,
    stderr: '',
    stdoutTruncated: false,
    stderrTruncated: false,
    code: 0,
    signal: null,
  };
}

function eip712signOutput(o: { data: string; signer: string; signature: string }): string {
  return [
    `Domain hash: 0x${o.data.slice(6, 70)}`,
    `Message hash: 0x${o.data.slice(70)}`,
    `Signing as: ${o.signer}`,
    '',
    'Data sent to device, awaiting signature...done',
    '',
    `Data: ${o.data}`,
    `Signer: ${o.signer}`,
    `Signature: ${o.signature}`,
    '',
  ].join('\n');
}

async function signExpected(data: Hex = EXPECTED_DATA): Promise<Hex> {
  return serializeSignature(await sign({ hash: keccak256(data), privateKey: PRIVATE_KEY }));
}

describe('buildHdPath', () => {
  it('builds the Ethereum derivation path for non-negative safe integers', () => {
    expect(buildHdPath(0)).toBe("m/44'/60'/0'/0/0");
    expect(buildHdPath(3)).toBe("m/44'/60'/3'/0/0");
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 1e21])(
    'rejects invalid account index (%p)',
    badIndex => {
      expect(() => buildHdPath(badIndex)).toThrow(/non-negative integer/);
    }
  );
});

describe('getEip712SignPath', () => {
  const originalGopath = process.env.GOPATH;

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.GOPATH;
    mockHomedir.mockReturnValue('/home/tester');
    mockExistsSync.mockReturnValue(false);
  });

  afterEach(() => {
    if (originalGopath === undefined) {
      delete process.env.GOPATH;
    } else {
      process.env.GOPATH = originalGopath;
    }
  });

  it('prefers the first matching entry in GOPATH', () => {
    process.env.GOPATH = ['/first/go', '/second/go'].join(delimiter);
    const secondBin = join('/second/go', 'bin', 'eip712sign');
    mockExistsSync.mockImplementation(p => p === secondBin);

    expect(getEip712SignPath()).toBe(secondBin);
  });

  it('falls back to ~/go/bin/eip712sign when GOPATH has no match', () => {
    const defaultBin = join('/home/tester', 'go', 'bin', 'eip712sign');
    mockExistsSync.mockImplementation(p => p === defaultBin);

    expect(getEip712SignPath()).toBe(defaultBin);
  });

  it('falls back to bare eip712sign on PATH when not in GOPATH or ~/go/bin', () => {
    expect(getEip712SignPath()).toBe('eip712sign');
  });
});

describe('parseEip712signOutput', () => {
  const validData = '0x1901' + 'aa'.repeat(64);
  const validSigner = '0x' + '1'.repeat(40);
  const sigBody = 'ab'.repeat(64);

  it('parses Data, Signer, and bare Signature lines', () => {
    const stdout = [
      'Data sent to device, awaiting signature...done',
      `Data: ${validData}`,
      `Signer: ${validSigner}`,
      `Signature: ${sigBody}1b`,
    ].join('\n');

    expect(parseEip712signOutput(stdout)).toEqual({
      data: validData,
      signer: validSigner,
      signature: `0x${sigBody}1b`,
    });
  });

  it('strips a 0x prefix from Signature and normalizes v = 0/1 to 27/28', () => {
    const stdout0 = `Data: ${validData}\nSigner: ${validSigner}\nSignature: 0x${sigBody}00`;
    const stdout1 = `Data: ${validData}\nSigner: ${validSigner}\nSignature: ${sigBody}01`;

    expect(parseEip712signOutput(stdout0)?.signature).toBe(`0x${sigBody}1b`);
    expect(parseEip712signOutput(stdout1)?.signature).toBe(`0x${sigBody}1c`);
  });

  it('rejects invalid v values outside {0, 1, 27, 28}', () => {
    expect(
      parseEip712signOutput(`Data: ${validData}\nSigner: ${validSigner}\nSignature: ${sigBody}02`)
    ).toBeNull();
    expect(
      parseEip712signOutput(`Data: ${validData}\nSigner: ${validSigner}\nSignature: ${sigBody}1d`)
    ).toBeNull();
  });

  it('returns null when any required line is missing or malformed', () => {
    expect(parseEip712signOutput(undefined)).toBeNull();
    expect(parseEip712signOutput('')).toBeNull();
    expect(parseEip712signOutput(`Signer: ${validSigner}\nSignature: ${sigBody}1b`)).toBeNull();
    expect(
      parseEip712signOutput(
        `Data: 0x1902${'aa'.repeat(64)}\nSigner: ${validSigner}\nSignature: ${sigBody}1b`
      )
    ).toBeNull();
  });
});

describe('runEip712sign', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockExistsSync.mockReturnValue(false);
    mockHomedir.mockReturnValue('/home/tester');
  });

  it('invokes runCommand with default timeout, sanitized env, and forwarded signal', async () => {
    const prevAws = process.env.AWS_SECRET_ACCESS_KEY;
    const prevGh = process.env.GITHUB_TOKEN;
    process.env.AWS_SECRET_ACCESS_KEY = 'secret-aws-key';
    process.env.GITHUB_TOKEN = 'ghp_secret';
    try {
      const controller = new AbortController();
      mockRunCommand.mockResolvedValue(okResult('ok'));

      const res = await runEip712sign(['--ledger'], { signal: controller.signal });

      expect(res).toEqual({ success: true, stdout: 'ok' });
      expect(mockRunCommand).toHaveBeenCalledWith({
        command: 'eip712sign',
        args: ['--ledger'],
        cwd: process.cwd(),
        timeoutMs: SIGN_TIMEOUT_MS,
        env: expect.not.objectContaining({
          AWS_SECRET_ACCESS_KEY: expect.anything(),
          GITHUB_TOKEN: expect.anything(),
        }),
        signal: controller.signal,
      });
      const passedEnv = mockRunCommand.mock.calls[0]?.[0]?.env;
      expect(passedEnv?.PATH).toBe(process.env.PATH);
    } finally {
      if (prevAws === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
      else process.env.AWS_SECRET_ACCESS_KEY = prevAws;
      if (prevGh === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prevGh;
    }
  });

  it('maps non-zero exit codes and signal terminations without treating them as timeouts', async () => {
    mockRunCommand.mockResolvedValueOnce({
      stdout: '',
      stderr: 'user denied',
      stdoutTruncated: false,
      stderrTruncated: false,
      code: 1,
      signal: null,
    });
    expect(await runEip712sign(['--ledger'])).toEqual({
      success: false,
      stdout: '',
      stderr: 'user denied',
      timedOut: false,
      aborted: false,
      notFound: false,
    });

    mockRunCommand.mockResolvedValueOnce({
      stdout: '',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      code: null,
      signal: 'SIGTERM',
    });
    expect(await runEip712sign(['--ledger'])).toEqual({
      success: false,
      stdout: '',
      stderr: 'eip712sign terminated by signal SIGTERM',
      timedOut: false,
      aborted: false,
      notFound: false,
    });
  });

  it('falls back to exit code when stderr is whitespace-only', async () => {
    mockRunCommand.mockResolvedValueOnce({
      stdout: '',
      stderr: '   \n\t  ',
      stdoutTruncated: false,
      stderrTruncated: false,
      code: 1,
      signal: null,
    });
    expect(await runEip712sign(['--ledger'])).toEqual({
      success: false,
      stdout: '',
      stderr: 'eip712sign exited with code 1',
      timedOut: false,
      aborted: false,
      notFound: false,
    });
  });

  it('distinguishes CommandTimeoutError, AbortError, and ENOENT spawn errors', async () => {
    mockRunCommand.mockRejectedValueOnce(new CommandTimeoutError('timed out after 100ms'));
    expect(await runEip712sign(['--ledger'], { timeoutMs: 100 })).toMatchObject({
      success: false,
      timedOut: true,
      aborted: false,
      notFound: false,
    });

    mockRunCommand.mockRejectedValueOnce(createAbortError('aborted'));
    expect(await runEip712sign(['--ledger'])).toMatchObject({
      success: false,
      timedOut: false,
      aborted: true,
      notFound: false,
    });

    const enoent = Object.assign(new Error('spawn eip712sign ENOENT'), { code: 'ENOENT' });
    mockRunCommand.mockRejectedValueOnce(
      new Error('Failed to start "eip712sign"', { cause: enoent })
    );
    expect(await runEip712sign(['--ledger'])).toMatchObject({
      success: false,
      timedOut: false,
      aborted: false,
      notFound: true,
    });
  });
});

describe('signWithEip712sign', () => {
  const mapError = jest.fn<(stderr: string) => string>(stderr => `mapped: ${stderr}`);

  beforeEach(() => {
    jest.clearAllMocks();
    mockExistsSync.mockReturnValue(false);
    mockHomedir.mockReturnValue('/home/tester');
  });

  it('returns bare 130-hex signature and checksummed signer when output and recovery match', async () => {
    const signature = await signExpected();
    const rawV = signature.slice(-2) === '1b' ? '00' : '01';
    mockRunCommand.mockResolvedValue(
      okResult(
        eip712signOutput({
          data: EXPECTED_DATA,
          signer: account.address.toLowerCase(),
          signature: `0x${signature.slice(2, -2)}${rawV}`,
        })
      )
    );

    const res = await signWithEip712sign({
      args: ['--ledger'],
      expectedData: EXPECTED_DATA,
      deviceName: 'Ledger',
      mapError,
    });

    expect(res).toEqual({
      success: true,
      data: EXPECTED_DATA,
      signer: account.address,
      signature: signature.slice(2),
    });
  });

  it('rejects output whose Data does not match expectedData', async () => {
    const otherData = ('0x1901' + 'cc'.repeat(64)) as Hex;
    const signature = await signExpected(otherData);
    mockRunCommand.mockResolvedValue(
      okResult(
        eip712signOutput({
          data: otherData,
          signer: account.address,
          signature: signature.slice(2),
        })
      )
    );

    const res = await signWithEip712sign({
      args: ['--ledger'],
      expectedData: EXPECTED_DATA,
      deviceName: 'Ledger',
      mapError,
    });

    expect(res.success).toBe(false);
    expect(res.error).toMatch(/eip712sign signed .* expected/);
  });

  it('rejects a signature that recovers to a different address and passes checksummed signer to formatter', async () => {
    const signature = await signExpected();
    const wrongSignerLower = '0x' + 'a'.repeat(40);
    const wrongSignerChecksum = getAddress(wrongSignerLower);
    mockRunCommand.mockResolvedValue(
      okResult(
        eip712signOutput({
          data: EXPECTED_DATA,
          signer: wrongSignerLower,
          signature: signature.slice(2),
        })
      )
    );

    const defaultRes = await signWithEip712sign({
      args: ['--ledger'],
      expectedData: EXPECTED_DATA,
      deviceName: 'Ledger',
      mapError,
    });
    expect(defaultRes.success).toBe(false);
    expect(defaultRes.error).toContain(
      `Ledger signature recovers to ${account.address}, expected ${wrongSignerChecksum}`
    );

    const formatRecoveryMismatch = jest.fn((rec: string, exp: string) => `${rec} != ${exp}`);
    const customRes = await signWithEip712sign({
      args: ['--trezor'],
      expectedData: EXPECTED_DATA,
      deviceName: 'Trezor',
      mapError,
      formatRecoveryMismatch,
    });
    expect(formatRecoveryMismatch).toHaveBeenCalledWith(account.address, wrongSignerChecksum);
    expect(customRes).toEqual({
      success: false,
      error: `${account.address} != ${wrongSignerChecksum}`,
    });
  });

  it('fails cleanly on unparseable output', async () => {
    mockRunCommand.mockResolvedValue(okResult('Signer: 0xabc'));

    const res = await signWithEip712sign({
      args: ['--ledger'],
      expectedData: EXPECTED_DATA,
      deviceName: 'Ledger',
      mapError,
    });

    expect(res.success).toBe(false);
    expect(res.error).toMatch(/Could not extract signature/);
  });

  it('returns shared missing-binary error on ENOENT without calling mapError', async () => {
    const enoent = Object.assign(new Error('spawn eip712sign ENOENT'), { code: 'ENOENT' });
    mockRunCommand.mockRejectedValue(new Error('Failed to start "eip712sign"', { cause: enoent }));

    const res = await signWithEip712sign({
      args: ['--ledger'],
      expectedData: EXPECTED_DATA,
      deviceName: 'Ledger',
      mapError,
    });

    expect(res).toEqual({ success: false, error: EIP712SIGN_NOT_FOUND_ERROR });
    expect(mapError).not.toHaveBeenCalled();
  });

  it('returns clear messages for timeouts, aborts, and device stderr errors', async () => {
    mockRunCommand.mockRejectedValueOnce(new CommandTimeoutError('timed out'));
    expect(
      await signWithEip712sign({
        args: ['--ledger'],
        expectedData: EXPECTED_DATA,
        deviceName: 'Ledger',
        mapError,
      })
    ).toEqual({
      success: false,
      error: 'Timed out waiting for confirmation on the Ledger device',
    });

    mockRunCommand.mockRejectedValueOnce(createAbortError('cancelled'));
    expect(
      await signWithEip712sign({
        args: ['--trezor'],
        expectedData: EXPECTED_DATA,
        deviceName: 'Trezor',
        mapError,
      })
    ).toEqual({
      success: false,
      error: 'Trezor signing was cancelled',
    });

    mockRunCommand.mockResolvedValueOnce({
      stdout: '',
      stderr: 'user denied',
      stdoutTruncated: false,
      stderrTruncated: false,
      code: 1,
      signal: null,
    });
    expect(
      await signWithEip712sign({
        args: ['--ledger'],
        expectedData: EXPECTED_DATA,
        deviceName: 'Ledger',
        mapError,
      })
    ).toEqual({
      success: false,
      error: 'mapped: user denied',
    });
    expect(mapError).toHaveBeenCalledWith('user denied');
  });

  it('bounds oversized unmatched stderr errors with tailOutput', async () => {
    const hugeStderr = 'x'.repeat(5000);
    mockRunCommand.mockResolvedValueOnce({
      stdout: '',
      stderr: hugeStderr,
      stdoutTruncated: false,
      stderrTruncated: false,
      code: 1,
      signal: null,
    });

    const res = await signWithEip712sign({
      args: ['--ledger'],
      expectedData: EXPECTED_DATA,
      deviceName: 'Ledger',
      mapError: s => s,
    });

    expect(res).toEqual({ success: false, error: tailOutput(hugeStderr) });
  });
});
