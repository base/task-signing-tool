import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import http from 'http';
import { Address, encodePacked, Hex } from 'viem';
import { isAbortError } from '../abort';
import { DEFAULT_RPC_TIMEOUT_MS, DepositTransaction, L2GasEstimator } from '../l2-gas-estimator';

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

    it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
      'rejects invalid constructor timeoutMs (%s)',
      timeoutMs => {
        expect(() => new L2GasEstimator({ timeoutMs })).toThrow(RangeError);
      }
    );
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

    it('returns null for unsupported TransactionDeposited versions', () => {
      const validOpaque = buildOpaqueData({ data: '0x1234' });
      const output = buildForgeTrace({
        from: FROM_ADDR,
        to: TO_ADDR,
        version: '1',
        opaqueData: validOpaque,
      });

      expect(estimator.extractDepositFromForgeOutput(output)).toBeNull();
    });

    it('returns null when opaqueData is missing, empty, non-hex, or odd-length', () => {
      expect(
        estimator.extractDepositFromForgeOutput(
          buildForgeTrace({ from: FROM_ADDR, to: TO_ADDR, version: '0' })
        )
      ).toBeNull();

      for (const badOpaque of [
        '0x',
        '0x' + 'a'.repeat(147), // 73.5 bytes (odd length)
        '0x' + 'a'.repeat(144) + 'zz', // invalid hex chars
      ]) {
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

    it('rejects invalid RPC URLs and invalid timeoutMs without hitting the network', async () => {
      const estimator = new L2GasEstimator();

      await expect(estimator.estimateL2Gas('', sampleDeposit)).rejects.toThrow(
        /Invalid L2 RPC URL/
      );
      await expect(estimator.estimateL2Gas('not-a-url', sampleDeposit)).rejects.toThrow(
        /Invalid L2 RPC URL/
      );
      await expect(estimator.estimateL2Gas('ws://127.0.0.1:8545', sampleDeposit)).rejects.toThrow(
        /Invalid L2 RPC URL protocol/
      );
      await expect(
        estimator.estimateL2Gas('http://127.0.0.1:8545', sampleDeposit, { timeoutMs: 0 })
      ).rejects.toThrow(RangeError);
      await expect(
        estimator.estimateL2Gas('http://127.0.0.1:8545', sampleDeposit, { timeoutMs: -50 })
      ).rejects.toThrow(RangeError);
    });

    it('sends eth_estimateGas with expected transaction params and returns bigint gas', async () => {
      const receivedRequests: Array<{ method: string; params: unknown[] }> = [];
      const server = await startTestServer((req, res) => {
        let body = '';
        req.on('data', chunk => {
          body += chunk;
        });
        req.on('end', () => {
          const parsed = JSON.parse(body) as { id: number; method: string; params: unknown[] };
          receivedRequests.push({ method: parsed.method, params: parsed.params });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: '0x5208' }));
        });
      });

      try {
        const estimator = new L2GasEstimator();
        const gas = await estimator.estimateL2Gas(server.url, sampleDeposit);

        expect(gas).toBe(BigInt(21_000));
        expect(receivedRequests).toHaveLength(1);
        expect(receivedRequests[0].method).toBe('eth_estimateGas');
        expect(receivedRequests[0].params[0]).toEqual(
          expect.objectContaining({
            from: FROM_ADDR,
            to: TO_ADDR,
            value: '0x64',
            data: '0x12345678',
          })
        );
      } finally {
        await server.close();
      }
    });

    it('omits "to" for contract creation deposits (isCreation = true)', async () => {
      let sentTx: Record<string, unknown> | undefined;
      const server = await startTestServer((req, res) => {
        let body = '';
        req.on('data', chunk => {
          body += chunk;
        });
        req.on('end', () => {
          const parsed = JSON.parse(body) as {
            id: number;
            params: [Record<string, unknown>];
          };
          sentTx = parsed.params[0];
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: '0x186a0' }));
        });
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
        expect(sentTx).toBeDefined();
        expect(sentTx?.to).toBeUndefined();
        expect(sentTx?.from).toBe(FROM_ADDR);
        expect(sentTx?.data).toBe('0x6080604052');
      } finally {
        await server.close();
      }
    });

    it('wraps JSON-RPC errors with a descriptive error message', async () => {
      const server = await startTestServer((req, res) => {
        let body = '';
        req.on('data', chunk => {
          body += chunk;
        });
        req.on('end', () => {
          const parsed = JSON.parse(body) as { id: number };
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: parsed.id,
              error: { code: -32000, message: 'execution reverted' },
            })
          );
        });
      });

      try {
        const estimator = new L2GasEstimator();
        await expect(estimator.estimateL2Gas(server.url, sampleDeposit)).rejects.toThrow(
          /Failed to estimate L2 gas:.*execution reverted/i
        );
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
        // Keep connection open until aborted by caller.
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
  });
});
