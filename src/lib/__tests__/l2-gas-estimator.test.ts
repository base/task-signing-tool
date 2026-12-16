import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { Address, encodePacked, Hex } from 'viem';
import { isAbortError } from '../abort';
import { DepositTransaction, L2GasEstimator } from '../l2-gas-estimator';
import { startJsonRpcServer, startTestServer } from './http-helpers';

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

describe('L2GasEstimator', () => {
  let warnSpy: ReturnType<typeof jest.spyOn>;
  let logSpy: ReturnType<typeof jest.spyOn>;

  beforeEach(() => {
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
    logSpy.mockRestore();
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
      const output = buildForgeTrace({ from: FROM_ADDR, to: TO_ADDR, version: '0', opaqueData });

      expect(estimator.extractDepositFromForgeOutput(output)).toEqual({
        from: FROM_ADDR,
        to: TO_ADDR,
        value: BigInt('1000000000000000000'),
        gasLimit: BigInt(250_000),
        isCreation: false,
        data: '0xdeadbeef010203',
      });
    });

    it('handles exact 73-byte opaqueData (empty calldata) and contract creation deposits', () => {
      const emptyCalldata = buildOpaqueData({ value: BigInt(5), gasLimit: BigInt(21_000) });
      expect((emptyCalldata.length - 2) / 2).toBe(73);
      expect(
        estimator.extractDepositFromForgeOutput(
          buildForgeTrace({ from: FROM_ADDR, to: TO_ADDR, version: '0', opaqueData: emptyCalldata })
        )
      ).toEqual({
        from: FROM_ADDR,
        to: TO_ADDR,
        value: BigInt(5),
        gasLimit: BigInt(21_000),
        isCreation: false,
        data: '0x',
      });

      const creation = buildOpaqueData({
        gasLimit: BigInt(1_500_000),
        isCreation: true,
        data: '0x6080604052',
      });
      expect(
        estimator.extractDepositFromForgeOutput(
          buildForgeTrace({ from: FROM_ADDR, to: ZERO_ADDR, version: '0x00', opaqueData: creation })
        )
      ).toEqual({
        from: FROM_ADDR,
        to: ZERO_ADDR,
        value: BigInt(0),
        gasLimit: BigInt(1_500_000),
        isCreation: true,
        data: '0x6080604052',
      });
    });

    it('handles multiline traces, ANSI colors, and Forge labeled addresses with parens/colons/commas/brackets', () => {
      const opaqueData = buildOpaqueData({
        value: BigInt(9),
        gasLimit: BigInt(80_000),
        data: '0xcafe',
      });
      const esc = String.fromCharCode(0x1b);
      const output = [
        `${esc}[32memit TransactionDeposited(${esc}[0m`,
        `  from: to: Safe [v1], Proxy (L1): [${FROM_ADDR}],`,
        `  to: Target, L2: [${TO_ADDR}],`,
        '  version: 0x0,',
        `  opaqueData: ${opaqueData}`,
        ')',
      ].join('\n');

      expect(estimator.extractDepositFromForgeOutput(output)).toEqual({
        from: FROM_ADDR,
        to: TO_ADDR,
        value: BigInt(9),
        gasLimit: BigInt(80_000),
        isCreation: false,
        data: '0xcafe',
      });
    });

    it('returns null and warns when multiple TransactionDeposited events appear', () => {
      const first = buildOpaqueData({ value: BigInt(1) });
      const second = buildOpaqueData({ value: BigInt(2) });
      const output = [
        buildForgeTrace({ from: FROM_ADDR, to: TO_ADDR, version: '0', opaqueData: first }),
        buildForgeTrace({ from: TO_ADDR, to: FROM_ADDR, version: '0', opaqueData: second }),
      ].join('\n');

      expect(estimator.extractDepositFromForgeOutput(output)).toBeNull();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Found 2 TransactionDeposited events')
      );
    });

    it('returns null and warns when a second TransactionDeposited event is truncated', () => {
      const first = buildOpaqueData({ value: BigInt(1) });
      const output = [
        buildForgeTrace({ from: FROM_ADDR, to: TO_ADDR, version: '0', opaqueData: first }),
        `    ├─ emit TransactionDeposited(from: ${TO_ADDR}, to: ${FROM_ADDR}`,
      ].join('\n');

      expect(estimator.extractDepositFromForgeOutput(output)).toBeNull();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Malformed or truncated TransactionDeposited event')
      );
    });

    it('returns null and warns when forge output was truncated even if a valid event appears in the tail', () => {
      const output = buildForgeTrace({
        from: FROM_ADDR,
        to: TO_ADDR,
        version: '0',
        opaqueData: buildOpaqueData({ value: BigInt(1) }),
      });

      expect(estimator.extractDepositFromForgeOutput(output, { truncated: true })).toBeNull();
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Forge output was truncated'));
    });

    it.each([
      ['empty output', ''],
      ['no event', 'No events emitted'],
      ['empty parens', 'emit TransactionDeposited()'],
      [
        'missing from',
        buildForgeTrace({ to: TO_ADDR, version: '0', opaqueData: buildOpaqueData({}) }),
      ],
      [
        'overlong from',
        buildForgeTrace({
          from: `${FROM_ADDR}ff`,
          to: TO_ADDR,
          version: '0',
          opaqueData: buildOpaqueData({}),
        }),
      ],
      [
        'non-hex to',
        buildForgeTrace({
          from: FROM_ADDR,
          to: '0x' + 'g'.repeat(40),
          version: '0',
          opaqueData: buildOpaqueData({}),
        }),
      ],
      [
        'missing version',
        buildForgeTrace({ from: FROM_ADDR, to: TO_ADDR, opaqueData: buildOpaqueData({}) }),
      ],
      [
        'unsupported version',
        buildForgeTrace({
          from: FROM_ADDR,
          to: TO_ADDR,
          version: '1',
          opaqueData: buildOpaqueData({}),
        }),
      ],
      [
        'trailing version junk',
        buildForgeTrace({
          from: FROM_ADDR,
          to: TO_ADDR,
          version: '0 junk',
          opaqueData: buildOpaqueData({}),
        }),
      ],
      [
        'trailing opaqueData junk',
        buildForgeTrace({
          from: FROM_ADDR,
          to: TO_ADDR,
          version: '0',
          opaqueData: `${buildOpaqueData({})} junk`,
        }),
      ],
      [
        'odd-length opaqueData',
        buildForgeTrace({
          from: FROM_ADDR,
          to: TO_ADDR,
          version: '0',
          opaqueData: '0x' + 'a'.repeat(147),
        }),
      ],
      [
        'short opaqueData (72B)',
        buildForgeTrace({
          from: FROM_ADDR,
          to: TO_ADDR,
          version: '0',
          opaqueData: '0x' + '00'.repeat(72),
        }),
      ],
      [
        'invalid isCreation byte',
        buildForgeTrace({
          from: FROM_ADDR,
          to: TO_ADDR,
          version: '0',
          opaqueData: '0x' + '00'.repeat(72) + '02',
        }),
      ],
    ])('returns null on malformed input (%s)', (_label, input) => {
      expect(estimator.extractDepositFromForgeOutput(input)).toBeNull();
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

    it('sends eth_estimateGas with expected params and logs only RPC origin', async () => {
      const received: Array<{ method: string; params: unknown[] }> = [];
      const server = await startJsonRpcServer((parsed, res) => {
        received.push({ method: parsed.method, params: parsed.params });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: '0x5208' }));
      });

      try {
        const estimator = new L2GasEstimator();
        const gas = await estimator.estimateL2Gas(
          `${server.url}/v2/super-secret-key?token=hidden`,
          sampleDeposit
        );

        expect(gas).toBe(BigInt(21_000));
        expect(received).toEqual([
          {
            method: 'eth_estimateGas',
            params: [{ from: FROM_ADDR, to: TO_ADDR, value: '0x64', data: '0x12345678' }],
          },
        ]);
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
        expect(sentTx).toEqual({ from: FROM_ADDR, value: '0x64', data: '0x6080604052' });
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

    it('times out hung RPCs and honors caller AbortSignal', async () => {
      let onHit: (() => void) | undefined;
      const server = await startTestServer(() => {
        onHit?.();
      });

      try {
        const estimator = new L2GasEstimator({ timeoutMs: 120 });
        await expect(estimator.estimateL2Gas(server.url, sampleDeposit)).rejects.toThrow(
          /L2 gas estimation timed out after 120ms/
        );

        const secondHit = new Promise<void>(resolve => {
          onHit = resolve;
        });
        const controller = new AbortController();
        const promise = estimator.estimateL2Gas(server.url, sampleDeposit, {
          timeoutMs: 10_000,
          signal: controller.signal,
        });
        void promise.catch(() => {});
        await secondHit;
        controller.abort();
        const err = await promise.catch(e => e);
        expect(isAbortError(err)).toBe(true);
      } finally {
        await server.close();
      }
    });
  });
});
