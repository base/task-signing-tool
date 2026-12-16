import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import http from 'http';
import util from 'node:util';
import { Address, encodePacked, Hex } from 'viem';
import { isAbortError } from '../abort';
import {
  DEFAULT_RPC_TIMEOUT_MS,
  DepositTransaction,
  L2GasEstimator,
  MAX_RPC_TIMEOUT_MS,
  validateL2RpcUrl,
} from '../l2-gas-estimator';

const FROM_ADDR = '0x1111111111111111111111111111111111111111' as Address;
const TO_ADDR = '0x2222222222222222222222222222222222222222' as Address;
const ZERO_ADDR = '0x0000000000000000000000000000000000000000' as Address;

function buildOpaqueData(params: {
  msgValue?: bigint;
  value?: bigint;
  gasLimit?: bigint;
  isCreation?: boolean;
  data?: Hex;
}): Hex {
  return encodePacked(
    ['uint256', 'uint256', 'uint64', 'bool', 'bytes'],
    [
      params.msgValue ?? BigInt(0),
      params.value ?? BigInt(0),
      params.gasLimit ?? BigInt(100_000),
      params.isCreation ?? false,
      params.data ?? '0x',
    ]
  );
}

function buildForgeTrace(params: {
  from?: string;
  to?: string;
  version?: string;
  opaqueData?: string;
}): string {
  const fields: string[] = [];
  if (params.from !== undefined) fields.push(`from: ${params.from}`);
  if (params.to !== undefined) fields.push(`to: ${params.to}`);
  if (params.version !== undefined) fields.push(`version: ${params.version}`);
  if (params.opaqueData !== undefined) fields.push(`opaqueData: ${params.opaqueData}`);
  return [
    'Traces:',
    '  [12345] OptimismPortal::depositTransaction(...)',
    `    ├─ emit TransactionDeposited(${fields.join(', ')})`,
    '    └─ ← [Stop]',
  ].join('\n');
}

async function startTestServer(
  handler: http.RequestListener
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind local test HTTP server');
  }
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

type JsonRpcPayload = {
  id: number;
  method: string;
  params: unknown[];
};

async function startJsonRpcServer(
  handler: (payload: JsonRpcPayload, res: http.ServerResponse) => void
): Promise<{ url: string; close: () => Promise<void> }> {
  return startTestServer((req, res) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
    });
    req.on('end', () => {
      const parsed = JSON.parse(body) as JsonRpcPayload;
      handler(parsed, res);
    });
  });
}

describe('L2GasEstimator', () => {
  let warnSpy: ReturnType<typeof jest.spyOn>;
  let logSpy: ReturnType<typeof jest.spyOn>;
  let errorSpy: ReturnType<typeof jest.spyOn>;

  beforeEach(() => {
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
    logSpy.mockRestore();
    errorSpy.mockRestore();
  });

  describe('constructor', () => {
    it('uses DEFAULT_RPC_TIMEOUT_MS by default', () => {
      expect(DEFAULT_RPC_TIMEOUT_MS).toBeGreaterThan(0);
      expect(() => new L2GasEstimator()).not.toThrow();
    });

    it.each([
      0,
      -1,
      0.5,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      MAX_RPC_TIMEOUT_MS + 1,
    ])('rejects invalid constructor timeoutMs (%s)', timeoutMs => {
      expect(() => new L2GasEstimator({ timeoutMs })).toThrow(RangeError);
    });
  });

  describe('validateL2RpcUrl', () => {
    it('accepts http and https URLs and returns a parsed URL', () => {
      expect(validateL2RpcUrl('http://127.0.0.1:8545/v2/key').origin).toBe('http://127.0.0.1:8545');
      expect(validateL2RpcUrl('https://base-mainnet.example/v2/key?token=abc').origin).toBe(
        'https://base-mainnet.example'
      );
    });

    it('rejects malformed URLs and non-HTTP protocols without echoing input or parsed scheme', () => {
      expect(() => validateL2RpcUrl('')).toThrow(/^Invalid L2 RPC URL$/);
      expect(() => validateL2RpcUrl('not-a-url-secret')).toThrow(/^Invalid L2 RPC URL$/);
      expect(() => validateL2RpcUrl('ws://127.0.0.1:8545')).toThrow(
        /^Invalid L2 RPC URL protocol: must be http: or https:$/
      );
      expect(() => validateL2RpcUrl('secretcred:secretpass@rpc.example/v2/key')).toThrow(
        /^Invalid L2 RPC URL protocol: must be http: or https:$/
      );
    });
  });

  describe('extractDepositFromForgeOutput', () => {
    const estimator = new L2GasEstimator();

    it('extracts a valid TransactionDeposited event with calldata', () => {
      const opaqueData = buildOpaqueData({
        msgValue: BigInt(123),
        value: BigInt('1000000000000000000'),
        gasLimit: BigInt(250_000),
        isCreation: false,
        data: '0xdeadbeef010203',
      });
      const output = buildForgeTrace({
        from: FROM_ADDR,
        to: TO_ADDR,
        version: '0',
        opaqueData,
      });

      expect(estimator.extractDepositFromForgeOutput(output)).toEqual({
        from: FROM_ADDR,
        to: TO_ADDR,
        value: BigInt('1000000000000000000'),
        gasLimit: BigInt(250_000),
        isCreation: false,
        data: '0xdeadbeef010203',
      });
    });

    it('handles an exact 73-byte opaqueData payload (empty calldata)', () => {
      const opaqueData = buildOpaqueData({
        value: BigInt(5),
        gasLimit: BigInt(21_000),
        isCreation: false,
        data: '0x',
      });
      expect((opaqueData.length - 2) / 2).toBe(73);

      const output = buildForgeTrace({
        from: FROM_ADDR,
        to: TO_ADDR,
        version: '0',
        opaqueData,
      });

      expect(estimator.extractDepositFromForgeOutput(output)).toEqual({
        from: FROM_ADDR,
        to: TO_ADDR,
        value: BigInt(5),
        gasLimit: BigInt(21_000),
        isCreation: false,
        data: '0x',
      });
    });

    it('extracts contract-creation deposits (isCreation = true)', () => {
      const opaqueData = buildOpaqueData({
        value: BigInt(0),
        gasLimit: BigInt(1_500_000),
        isCreation: true,
        data: '0x6080604052',
      });
      const output = buildForgeTrace({
        from: FROM_ADDR,
        to: ZERO_ADDR,
        version: '0',
        opaqueData,
      });

      expect(estimator.extractDepositFromForgeOutput(output)).toEqual({
        from: FROM_ADDR,
        to: ZERO_ADDR,
        value: BigInt(0),
        gasLimit: BigInt(1_500_000),
        isCreation: true,
        data: '0x6080604052',
      });
    });

    it('handles multiline TransactionDeposited event formatting', () => {
      const opaqueData = buildOpaqueData({
        value: BigInt(42),
        gasLimit: BigInt(50_000),
        data: '0xabcd',
      });
      const output = `emit TransactionDeposited(\n  from: ${FROM_ADDR},\n  to: ${TO_ADDR},\n  version: 0,\n  opaqueData: ${opaqueData}\n)`;

      expect(estimator.extractDepositFromForgeOutput(output)).toEqual({
        from: FROM_ADDR,
        to: TO_ADDR,
        value: BigInt(42),
        gasLimit: BigInt(50_000),
        isCreation: false,
        data: '0xabcd',
      });
    });

    it.each(['0', '0x0', '0x00', '0x' + '00'.repeat(32)])(
      'accepts zero version encoding (%s)',
      version => {
        const opaqueData = buildOpaqueData({ data: '0x1234' });
        const output = buildForgeTrace({
          from: FROM_ADDR,
          to: TO_ADDR,
          version,
          opaqueData,
        });

        expect(estimator.extractDepositFromForgeOutput(output)).not.toBeNull();
      }
    );

    it('extracts Forge labeled addresses including labels containing parentheses', () => {
      const opaqueData = buildOpaqueData({
        value: BigInt(7),
        gasLimit: BigInt(75_000),
        data: '0xbeef',
      });
      const output = buildForgeTrace({
        from: `L1CrossDomainMessenger (Proxy): [${FROM_ADDR}]`,
        to: `L2CrossDomainMessenger: [${TO_ADDR}]`,
        version: '0',
        opaqueData,
      });

      expect(estimator.extractDepositFromForgeOutput(output)).toEqual({
        from: FROM_ADDR,
        to: TO_ADDR,
        value: BigInt(7),
        gasLimit: BigInt(75_000),
        isCreation: false,
        data: '0xbeef',
      });
    });

    it('handles labels containing colons and commas without confusing from and to fields', () => {
      const opaqueData = buildOpaqueData({
        value: BigInt(9),
        gasLimit: BigInt(80_000),
        data: '0xcafe',
      });
      const output = buildForgeTrace({
        from: `to: Sender, Proxy (v1): [${FROM_ADDR}]`,
        to: `Target, L2: [${TO_ADDR}]`,
        version: '0',
        opaqueData,
      });

      expect(estimator.extractDepositFromForgeOutput(output)).toEqual({
        from: FROM_ADDR,
        to: TO_ADDR,
        value: BigInt(9),
        gasLimit: BigInt(80_000),
        isCreation: false,
        data: '0xcafe',
      });
    });

    it('rejects trailing junk after version or opaqueData', () => {
      const validOpaque = buildOpaqueData({ data: '0x1234' });
      expect(
        estimator.extractDepositFromForgeOutput(
          buildForgeTrace({
            from: FROM_ADDR,
            to: TO_ADDR,
            version: '0 junk',
            opaqueData: validOpaque,
          })
        )
      ).toBeNull();
      expect(
        estimator.extractDepositFromForgeOutput(
          buildForgeTrace({
            from: FROM_ADDR,
            to: TO_ADDR,
            version: '0',
            opaqueData: `${validOpaque} junk`,
          })
        )
      ).toBeNull();
    });

    it('warns when multiple TransactionDeposited events appear and extracts the first', () => {
      const firstOpaque = buildOpaqueData({ value: BigInt(1), gasLimit: BigInt(21_000) });
      const secondOpaque = buildOpaqueData({ value: BigInt(2), gasLimit: BigInt(42_000) });
      const output = [
        buildForgeTrace({ from: FROM_ADDR, to: TO_ADDR, version: '0', opaqueData: firstOpaque }),
        buildForgeTrace({ from: TO_ADDR, to: FROM_ADDR, version: '0', opaqueData: secondOpaque }),
      ].join('\n');

      const result = estimator.extractDepositFromForgeOutput(output);
      expect(result?.value).toBe(BigInt(1));
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Found 2 TransactionDeposited events')
      );
    });

    it('returns null for empty output or output without TransactionDeposited', () => {
      expect(estimator.extractDepositFromForgeOutput('')).toBeNull();
      expect(estimator.extractDepositFromForgeOutput('No events emitted')).toBeNull();
      expect(estimator.extractDepositFromForgeOutput('emit TransactionDeposited()')).toBeNull();
    });

    it('returns null when from or to address is missing, truncated, overlong, or non-hex', () => {
      const validOpaque = buildOpaqueData({ data: '0x1234' });

      expect(
        estimator.extractDepositFromForgeOutput(
          buildForgeTrace({ to: TO_ADDR, version: '0', opaqueData: validOpaque })
        )
      ).toBeNull();
      expect(
        estimator.extractDepositFromForgeOutput(
          buildForgeTrace({ from: FROM_ADDR, version: '0', opaqueData: validOpaque })
        )
      ).toBeNull();
      expect(
        estimator.extractDepositFromForgeOutput(
          buildForgeTrace({
            from: '0x1234',
            to: TO_ADDR,
            version: '0',
            opaqueData: validOpaque,
          })
        )
      ).toBeNull();
      expect(
        estimator.extractDepositFromForgeOutput(
          buildForgeTrace({
            from: `${FROM_ADDR}ff`,
            to: TO_ADDR,
            version: '0',
            opaqueData: validOpaque,
          })
        )
      ).toBeNull();
      expect(
        estimator.extractDepositFromForgeOutput(
          buildForgeTrace({
            from: FROM_ADDR,
            to: '0x' + 'g'.repeat(40),
            version: '0',
            opaqueData: validOpaque,
          })
        )
      ).toBeNull();
    });

    it('returns null when version is missing or unsupported', () => {
      const validOpaque = buildOpaqueData({ data: '0x1234' });

      expect(
        estimator.extractDepositFromForgeOutput(
          buildForgeTrace({ from: FROM_ADDR, to: TO_ADDR, opaqueData: validOpaque })
        )
      ).toBeNull();

      for (const badVersion of ['1', '0x1', '0x01']) {
        expect(
          estimator.extractDepositFromForgeOutput(
            buildForgeTrace({
              from: FROM_ADDR,
              to: TO_ADDR,
              version: badVersion,
              opaqueData: validOpaque,
            })
          )
        ).toBeNull();
      }
    });

    it('returns null when opaqueData is missing, empty, non-hex, or odd-length', () => {
      expect(
        estimator.extractDepositFromForgeOutput(
          buildForgeTrace({ from: FROM_ADDR, to: TO_ADDR, version: '0' })
        )
      ).toBeNull();

      for (const badOpaque of ['0x', '0x' + 'a'.repeat(147), '0x' + 'a'.repeat(144) + 'zz']) {
        expect(
          estimator.extractDepositFromForgeOutput(
            buildForgeTrace({
              from: FROM_ADDR,
              to: TO_ADDR,
              version: '0',
              opaqueData: badOpaque,
            })
          )
        ).toBeNull();
      }
    });

    it('returns null when opaqueData is shorter than 73 bytes', () => {
      for (const byteCount of [1, 32, 64, 72]) {
        const shortOpaque = '0x' + '00'.repeat(byteCount);
        expect(
          estimator.extractDepositFromForgeOutput(
            buildForgeTrace({
              from: FROM_ADDR,
              to: TO_ADDR,
              version: '0',
              opaqueData: shortOpaque,
            })
          )
        ).toBeNull();
      }
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('opaqueData is too short'));
    });

    it('returns null when isCreation byte is neither 0x00 nor 0x01', () => {
      const invalidBoolOpaque = '0x' + '00'.repeat(72) + '02';
      const output = buildForgeTrace({
        from: FROM_ADDR,
        to: TO_ADDR,
        version: '0',
        opaqueData: invalidBoolOpaque,
      });

      expect(estimator.extractDepositFromForgeOutput(output)).toBeNull();
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid isCreation byte'));
    });
  });

  describe('estimateL2Gas', () => {
    const sampleDeposit: DepositTransaction = {
      from: FROM_ADDR,
      to: TO_ADDR,
      value: BigInt(100),
      gasLimit: BigInt(200_000),
      isCreation: false,
      data: '0x12345678',
    };

    it('rejects invalid RPC URLs and invalid timeoutMs without hitting the network or echoing input', async () => {
      const estimator = new L2GasEstimator();

      await expect(estimator.estimateL2Gas('', sampleDeposit)).rejects.toThrow(
        /^Invalid L2 RPC URL$/
      );
      await expect(
        estimator.estimateL2Gas('not-a-url-secret-api-key', sampleDeposit)
      ).rejects.toThrow(/^Invalid L2 RPC URL$/);
      await expect(estimator.estimateL2Gas('ws://127.0.0.1:8545', sampleDeposit)).rejects.toThrow(
        /Invalid L2 RPC URL protocol/
      );
      await expect(
        estimator.estimateL2Gas('http://127.0.0.1:8545', sampleDeposit, { timeoutMs: 0 })
      ).rejects.toThrow(RangeError);
      await expect(
        estimator.estimateL2Gas('http://127.0.0.1:8545', sampleDeposit, { timeoutMs: -50 })
      ).rejects.toThrow(RangeError);
      await expect(
        estimator.estimateL2Gas('http://127.0.0.1:8545', sampleDeposit, {
          timeoutMs: MAX_RPC_TIMEOUT_MS + 1,
        })
      ).rejects.toThrow(RangeError);
      await expect(
        estimator.estimateL2Gas('http://127.0.0.1:8545', sampleDeposit, { timeoutMs: 0.5 })
      ).rejects.toThrow(RangeError);
    });

    it('sends eth_estimateGas with expected transaction params and logs only RPC origin', async () => {
      const receivedRequests: Array<{ method: string; params: unknown[] }> = [];
      const server = await startJsonRpcServer((parsed, res) => {
        receivedRequests.push({ method: parsed.method, params: parsed.params });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: '0x5208' }));
      });

      try {
        const estimator = new L2GasEstimator();
        const urlWithSecret = `${server.url}/v2/super-secret-key?token=hidden`;
        const gas = await estimator.estimateL2Gas(urlWithSecret, sampleDeposit);

        expect(gas).toBe(BigInt(21_000));
        expect(receivedRequests).toHaveLength(1);
        expect(receivedRequests[0].method).toBe('eth_estimateGas');
        expect(receivedRequests[0].params[0]).toEqual({
          from: FROM_ADDR,
          to: TO_ADDR,
          value: '0x64',
          data: '0x12345678',
        });

        const loggedText = logSpy.mock.calls.flat().join('\n');
        expect(loggedText).toContain(server.url);
        expect(loggedText).not.toContain('super-secret-key');
        expect(loggedText).not.toContain('token=hidden');
      } finally {
        await server.close();
      }
    });

    it('omits "to" and logs contract creation when isCreation is true', async () => {
      let sentTx: Record<string, unknown> | undefined;
      const server = await startJsonRpcServer((parsed, res) => {
        sentTx = parsed.params[0] as Record<string, unknown>;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: '0x186a0' }));
      });

      try {
        const estimator = new L2GasEstimator();
        const gas = await estimator.estimateL2Gas(server.url, {
          ...sampleDeposit,
          to: ZERO_ADDR,
          isCreation: true,
          data: '0x6080604052',
        });

        expect(gas).toBe(BigInt(100_000));
        expect(sentTx).toEqual({
          from: FROM_ADDR,
          value: '0x64',
          data: '0x6080604052',
        });
        expect(logSpy).toHaveBeenCalledWith('   Target: <contract creation>');
      } finally {
        await server.close();
      }
    });

    it.each([null, 'not-hex', '0x', '0x0', 12345])(
      'rejects malformed or non-positive eth_estimateGas response (%p)',
      async badResult => {
        const server = await startJsonRpcServer((parsed, res) => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: badResult }));
        });

        try {
          const estimator = new L2GasEstimator();
          await expect(estimator.estimateL2Gas(server.url, sampleDeposit)).rejects.toThrow(
            /Invalid eth_estimateGas response/
          );
        } finally {
          await server.close();
        }
      }
    );

    it.each([
      {
        label: 'path + token query',
        buildUrl: (base: string) => `${base}/v2/secret-api-token?token=hidden-query-secret`,
      },
      {
        label: 'basic auth + secret path',
        buildUrl: (base: string) =>
          base.replace('http://', 'http://rpcuser:secret-basic-pass@') +
          '/v2/secret-api-token?token=hidden-query-secret',
      },
    ])(
      'redacts RPC secrets from error messages and inspected errors on JSON-RPC errors ($label)',
      async ({ buildUrl }) => {
        const server = await startJsonRpcServer((parsed, res) => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: parsed.id,
              error: { code: -32000, message: 'execution reverted' },
            })
          );
        });

        try {
          const estimator = new L2GasEstimator();
          const urlWithSecret = buildUrl(server.url);
          const err = await estimator.estimateL2Gas(urlWithSecret, sampleDeposit).catch(e => e);

          expect(err).toBeInstanceOf(Error);
          expect((err as Error).message).toMatch(
            /Failed to estimate L2 gas:[\s\S]*execution reverted/i
          );
          expect((err as Error).cause).toBeUndefined();
          const inspected = util.inspect(err);
          for (const leaked of ['secret-api-token', 'hidden-query-secret', 'secret-basic-pass']) {
            expect((err as Error).message).not.toContain(leaked);
            expect(inspected).not.toContain(leaked);
          }
          expect(errorSpy).not.toHaveBeenCalled();
        } finally {
          await server.close();
        }
      }
    );

    it('redacts RPC secrets from error messages and inspected errors on HTTP 500 errors', async () => {
      const server = await startTestServer((_req, res) => {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('Internal Server Error');
      });

      try {
        const estimator = new L2GasEstimator({ timeoutMs: 2_000 });
        const urlWithSecret =
          server.url.replace('http://', 'http://rpcuser:secret-basic-pass@') +
          '/v2/secret-api-token?token=hidden-query-secret';
        const err = await estimator.estimateL2Gas(urlWithSecret, sampleDeposit).catch(e => e);

        expect(err).toBeInstanceOf(Error);
        expect((err as Error).cause).toBeUndefined();
        const inspected = util.inspect(err);
        for (const leaked of ['secret-api-token', 'hidden-query-secret', 'secret-basic-pass']) {
          expect((err as Error).message).not.toContain(leaked);
          expect(inspected).not.toContain(leaked);
        }
      } finally {
        await server.close();
      }
    });

    it('redacts secret path and query fragments echoed verbatim by an upstream HTTP 403 body', async () => {
      const server = await startTestServer((req, res) => {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end(`Forbidden for path ${req.url}`);
      });

      try {
        const estimator = new L2GasEstimator({ timeoutMs: 2_000 });
        const urlWithSecret = `${server.url}/v2/secret-api-token?token=hidden-query-secret`;
        const err = await estimator.estimateL2Gas(urlWithSecret, sampleDeposit).catch(e => e);

        expect(err).toBeInstanceOf(Error);
        expect((err as Error).cause).toBeUndefined();
        const inspected = util.inspect(err);
        for (const leaked of ['secret-api-token', 'hidden-query-secret']) {
          expect((err as Error).message).not.toContain(leaked);
          expect(inspected).not.toContain(leaked);
        }
      } finally {
        await server.close();
      }
    });

    it('rejects immediately with AbortError when signal is already aborted', async () => {
      let requestCount = 0;
      const server = await startTestServer((_req, res) => {
        requestCount += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x5208' }));
      });

      try {
        const controller = new AbortController();
        controller.abort(new Error('already cancelled'));
        const estimator = new L2GasEstimator();

        const err = await estimator
          .estimateL2Gas(server.url, sampleDeposit, { signal: controller.signal })
          .catch(e => e);

        expect(isAbortError(err)).toBe(true);
        expect((err as Error).cause).toBeUndefined();
        expect(requestCount).toBe(0);
      } finally {
        await server.close();
      }
    });

    it('aborts an in-flight RPC call when the caller AbortSignal fires', async () => {
      let markHit!: () => void;
      const hit = new Promise<void>(resolve => {
        markHit = resolve;
      });
      const server = await startTestServer(() => {
        markHit();
      });

      try {
        const controller = new AbortController();
        const estimator = new L2GasEstimator({ timeoutMs: 10_000 });
        const startedAt = Date.now();
        const promise = estimator.estimateL2Gas(server.url, sampleDeposit, {
          signal: controller.signal,
        });
        void promise.catch(() => {});

        await hit;
        controller.abort(new Error('user cancelled'));
        const err = await promise.catch(e => e);

        expect(isAbortError(err)).toBe(true);
        expect(err).toBeInstanceOf(Error);
        expect((err as Error).message).toMatch(/aborted/i);
        expect(Date.now() - startedAt).toBeLessThan(3000);
      } finally {
        await server.close();
      }
    });

    it('times out a hung RPC call after the configured timeoutMs', async () => {
      const server = await startTestServer(() => {
        // Intentionally never respond.
      });

      try {
        const estimator = new L2GasEstimator();
        const startedAt = Date.now();
        await expect(
          estimator.estimateL2Gas(server.url, sampleDeposit, { timeoutMs: 150 })
        ).rejects.toThrow(/timed out after 150ms/);
        expect(Date.now() - startedAt).toBeLessThan(3000);
      } finally {
        await server.close();
      }
    });

    it('honors constructor timeoutMs when per-call timeoutMs is omitted', async () => {
      const server = await startTestServer(() => {
        // Intentionally never respond.
      });

      try {
        const estimator = new L2GasEstimator({ timeoutMs: 120 });
        await expect(estimator.estimateL2Gas(server.url, sampleDeposit)).rejects.toThrow(
          /timed out after 120ms/
        );
      } finally {
        await server.close();
      }
    });

    it('enforces timeoutMs even when the RPC returns 429 with a long Retry-After delay', async () => {
      const server = await startTestServer((_req, res) => {
        res.writeHead(429, { 'Content-Type': 'text/plain', 'Retry-After': '60' });
        res.end('Too Many Requests');
      });

      try {
        const estimator = new L2GasEstimator();
        const startedAt = Date.now();
        await expect(
          estimator.estimateL2Gas(server.url, sampleDeposit, { timeoutMs: 150 })
        ).rejects.toThrow(/timed out after 150ms/);
        expect(Date.now() - startedAt).toBeLessThan(3000);
      } finally {
        await server.close();
      }
    });

    it('aborts promptly during retry backoff when caller AbortSignal fires after 429 Retry-After', async () => {
      let markHit!: () => void;
      const hit = new Promise<void>(resolve => {
        markHit = resolve;
      });
      const server = await startTestServer((_req, res) => {
        markHit();
        res.writeHead(429, { 'Content-Type': 'text/plain', 'Retry-After': '60' });
        res.end('Too Many Requests');
      });

      try {
        const controller = new AbortController();
        const estimator = new L2GasEstimator({ timeoutMs: 10_000 });
        const startedAt = Date.now();
        const promise = estimator.estimateL2Gas(server.url, sampleDeposit, {
          signal: controller.signal,
        });
        void promise.catch(() => {});

        await hit;
        // Let viem enter its 60s Retry-After sleep before aborting.
        await new Promise(resolve => setTimeout(resolve, 30));
        controller.abort(new Error('cancelled during retry backoff'));
        const err = await promise.catch(e => e);

        expect(isAbortError(err)).toBe(true);
        expect(Date.now() - startedAt).toBeLessThan(3000);
      } finally {
        await server.close();
      }
    });
  });
});
