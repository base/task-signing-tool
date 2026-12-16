import { describe, expect, it } from '@jest/globals';
import util from 'node:util';
import { isAbortError } from '../abort';
import {
  assertValidTimeoutMs,
  parsePositiveHexQuantity,
  rpcRequest,
  validateHttpRpcUrl,
} from '../rpc';
import { startJsonRpcServer, startTestServer } from './http-helpers';

describe('rpc helpers', () => {
  describe('validateHttpRpcUrl', () => {
    it('accepts http and https URLs and returns a parsed URL', () => {
      expect(validateHttpRpcUrl('http://127.0.0.1:8545/v2/key').origin).toBe(
        'http://127.0.0.1:8545'
      );
      expect(validateHttpRpcUrl('https://base-mainnet.example/v2/key?token=abc').origin).toBe(
        'https://base-mainnet.example'
      );
    });

    it('rejects malformed URLs and non-HTTP protocols without echoing input or scheme', () => {
      expect(() => validateHttpRpcUrl('', 'L2 RPC URL')).toThrow(/^Invalid L2 RPC URL$/);
      expect(() => validateHttpRpcUrl('not-a-url-secret', 'L2 RPC URL')).toThrow(
        /^Invalid L2 RPC URL$/
      );
      expect(() => validateHttpRpcUrl('ws://127.0.0.1:8545', 'L2 RPC URL')).toThrow(
        /^Invalid L2 RPC URL protocol: must be http: or https:$/
      );
      expect(() =>
        validateHttpRpcUrl('secretcred:secretpass@rpc.example/v2/key', 'L2 RPC URL')
      ).toThrow(/^Invalid L2 RPC URL protocol: must be http: or https:$/);
    });
  });

  describe('assertValidTimeoutMs', () => {
    it.each([0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648])(
      'rejects invalid timeoutMs (%s)',
      timeoutMs => {
        expect(() => assertValidTimeoutMs(timeoutMs)).toThrow(RangeError);
      }
    );
  });

  describe('parsePositiveHexQuantity', () => {
    it('parses positive hex quantities', () => {
      expect(parsePositiveHexQuantity('0x1', 'eth_chainId')).toBe(BigInt(1));
      expect(parsePositiveHexQuantity('0x5208', 'eth_estimateGas')).toBe(BigInt(21_000));
    });

    it.each([null, undefined, '', '0x', '0x0', '0x00', '10', 'not-hex', 123])(
      'rejects malformed or non-positive value (%p)',
      badValue => {
        expect(() => parsePositiveHexQuantity(badValue, 'eth_chainId')).toThrow(
          /^Invalid eth_chainId response: expected positive hex quantity$/
        );
      }
    );
  });

  describe('rpcRequest', () => {
    const baseOpts = (
      rpcUrl: string,
      overrides: Partial<Parameters<typeof rpcRequest>[0]> = {}
    ) => ({
      rpcUrl,
      method: 'eth_chainId',
      timeoutMs: 2_000,
      abortMessage: 'aborted',
      timeoutMessage: 'timed out',
      errorPrefix: 'RPC failed',
      ...overrides,
    });

    it('formats JSON-RPC errors with code and revert details without leaking URL secrets', async () => {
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
        const secretUrl =
          server.url.replace('http://', 'http://rpcuser:secret-basic-pass@') +
          '/v2/secret-api-token?token=hidden-query-secret';
        const err = await rpcRequest(baseOpts(secretUrl)).catch(e => e);

        expect(err).toBeInstanceOf(Error);
        expect((err as Error).message).toBe('RPC failed: RPC error (-32000): execution reverted');
        expect((err as Error).cause).toBeUndefined();
        const inspected = util.inspect(err);
        for (const leaked of ['secret-api-token', 'hidden-query-secret', 'secret-basic-pass']) {
          expect(inspected).not.toContain(leaked);
        }
      } finally {
        await server.close();
      }
    });

    it('formats HTTP status errors safely even when upstream echoes URLs, auth headers, or short credentials', async () => {
      const server = await startTestServer((req, res) => {
        res.writeHead(401, { 'Content-Type': 'text/plain' });
        res.end(`Forbidden ${req.url} auth=${req.headers.authorization ?? ''}`);
      });

      try {
        // Short credentials ("a:e") and common path word ("mainnet") must not corrupt the message,
        // and echoed path/query/Base64 Authorization headers must never leak.
        const secretUrl =
          server.url.replace('http://', 'http://a:e@') +
          '/mainnet/secret-token?apiKey=hidden-query#secret-hash';
        const err = await rpcRequest(baseOpts(secretUrl)).catch(e => e);

        expect(err).toBeInstanceOf(Error);
        expect((err as Error).message).toBe(`RPC failed: HTTP 401 from ${server.url}`);
        expect((err as Error).cause).toBeUndefined();
        const inspected = util.inspect(err);
        for (const leaked of [
          'secret-token',
          'hidden-query',
          'secret-hash',
          Buffer.from('a:e').toString('base64'),
        ]) {
          expect(inspected).not.toContain(leaked);
        }
      } finally {
        await server.close();
      }
    });

    it('reports invalid JSON 200 responses with origin only', async () => {
      const server = await startTestServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('<html>not json</html>');
      });

      try {
        await expect(rpcRequest(baseOpts(`${server.url}/v2/secret-key`))).rejects.toThrow(
          `RPC failed: Invalid JSON response from ${server.url}`
        );
      } finally {
        await server.close();
      }
    });

    it('rejects immediately with AbortError when signal is already aborted', async () => {
      let requests = 0;
      const server = await startTestServer((_req, res) => {
        requests += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x1' }));
      });

      try {
        const controller = new AbortController();
        controller.abort(new Error('cancelled'));
        const err = await rpcRequest(baseOpts(server.url, { signal: controller.signal })).catch(
          e => e
        );

        expect(isAbortError(err)).toBe(true);
        expect((err as Error).cause).toBeUndefined();
        expect(requests).toBe(0);
      } finally {
        await server.close();
      }
    });

    it('enforces timeoutMs even on hung responses and 429 Retry-After backoff', async () => {
      const server = await startTestServer((_req, res) => {
        res.writeHead(429, { 'Content-Type': 'text/plain', 'Retry-After': '60' });
        res.end('Too Many Requests');
      });

      try {
        const startedAt = Date.now();
        await expect(
          rpcRequest(baseOpts(server.url, { timeoutMs: 120, timeoutMessage: 'timed out 120ms' }))
        ).rejects.toThrow('timed out 120ms');
        expect(Date.now() - startedAt).toBeLessThan(3000);
      } finally {
        await server.close();
      }
    });

    it('aborts promptly during 429 Retry-After backoff when caller signal fires', async () => {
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
        const startedAt = Date.now();
        const promise = rpcRequest(
          baseOpts(server.url, { timeoutMs: 10_000, signal: controller.signal })
        );
        void promise.catch(() => {});

        await hit;
        await new Promise(resolve => setTimeout(resolve, 30));
        controller.abort();
        const err = await promise.catch(e => e);

        expect(isAbortError(err)).toBe(true);
        expect(Date.now() - startedAt).toBeLessThan(3000);
      } finally {
        await server.close();
      }
    });
  });
});
