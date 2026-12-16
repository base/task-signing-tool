import {
  BaseError,
  createPublicClient,
  Hex,
  hexToBigInt,
  http,
  HttpRequestError,
  RpcRequestError,
} from 'viem';
import { createAbortError } from './abort';

const MAX_TIMER_MS = 2_147_483_647;
const HEX_QUANTITY_PATTERN = /^0x[0-9a-fA-F]+$/;

export type RpcRequestOptions = {
  rpcUrl: string;
  method: string;
  params?: readonly unknown[];
  timeoutMs: number;
  signal?: AbortSignal;
  urlLabel?: string;
  abortMessage: string;
  timeoutMessage: string;
  errorPrefix?: string;
};

export function validateHttpRpcUrl(rpcUrl: string, label: string = 'RPC URL'): URL {
  let parsed: URL;
  try {
    parsed = new URL(rpcUrl);
  } catch {
    throw new Error(`Invalid ${label}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid ${label} protocol: must be http: or https:`);
  }
  return parsed;
}

export function assertValidTimeoutMs(timeoutMs: number): void {
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMER_MS) {
    throw new RangeError(
      `Invalid RPC timeoutMs: ${timeoutMs}. Must be a positive integer up to ${MAX_TIMER_MS}.`
    );
  }
}

export function parsePositiveHexQuantity(value: unknown, method: string): bigint {
  if (typeof value !== 'string' || !HEX_QUANTITY_PATTERN.test(value)) {
    throw new Error(`Invalid ${method} response: expected positive hex quantity`);
  }
  const parsed = hexToBigInt(value as Hex);
  if (parsed <= BigInt(0)) {
    throw new Error(`Invalid ${method} response: expected positive hex quantity`);
  }
  return parsed;
}

function findInCauseChain<T>(error: unknown, match: (value: unknown) => value is T): T | undefined {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (typeof current === 'object' && current !== null && !seen.has(current)) {
    seen.add(current);
    if (match(current)) return current;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

function extractSystemErrorCode(error: unknown): string | undefined {
  const seen = new Set<unknown>();
  const queue: unknown[] = [error];
  while (queue.length > 0) {
    const current = queue.shift();
    if (typeof current !== 'object' || current === null || seen.has(current)) continue;
    seen.add(current);
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && code.length > 0) return code;
    const cause = (current as { cause?: unknown }).cause;
    if (cause !== undefined) queue.push(cause);
    const nested = (current as { errors?: unknown }).errors;
    if (Array.isArray(nested)) queue.push(...nested);
  }
  return undefined;
}

/**
 * Formats an RPC error from structured viem fields and the sanitized origin only,
 * avoiding raw URLs, HTTP response bodies, credentials, and request-body calldata dumps.
 */
function formatRpcError(error: unknown, origin: string): string {
  const rpcError = findInCauseChain(
    error,
    (e): e is RpcRequestError => e instanceof RpcRequestError
  );
  if (rpcError) {
    const detail = rpcError.details || rpcError.shortMessage;
    return `RPC error (${rpcError.code}): ${detail}`;
  }

  const httpError = findInCauseChain(
    error,
    (e): e is HttpRequestError => e instanceof HttpRequestError
  );
  if (httpError) {
    if (typeof httpError.status === 'number') {
      return `HTTP ${httpError.status} from ${origin}`;
    }
    if (httpError.cause instanceof SyntaxError) {
      return `Invalid JSON response from ${origin}`;
    }
    const sysCode = extractSystemErrorCode(httpError.cause);
    return `Network error communicating with ${origin}${sysCode ? ` (${sysCode})` : ''}`;
  }

  if (error instanceof BaseError) {
    return error.shortMessage;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

export async function rpcRequest(options: RpcRequestOptions): Promise<unknown> {
  const {
    rpcUrl,
    method,
    params,
    timeoutMs,
    signal,
    urlLabel = 'RPC URL',
    abortMessage,
    timeoutMessage,
    errorPrefix,
  } = options;
  const parsedUrl = validateHttpRpcUrl(rpcUrl, urlLabel);
  assertValidTimeoutMs(timeoutMs);

  if (signal?.aborted) {
    throw createAbortError(abortMessage);
  }

  // Disable viem's internal timer and pass one combined signal to client.request() so both
  // in-flight fetches and retry backoff delays honor timeoutMs and caller cancellation.
  const rpcTimeoutSignal = AbortSignal.timeout(timeoutMs);
  const rpcSignal = signal ? AbortSignal.any([signal, rpcTimeoutSignal]) : rpcTimeoutSignal;
  const client = createPublicClient({ transport: http(rpcUrl, { timeout: 0 }) });

  try {
    const request = params !== undefined ? { method, params } : { method };
    return await client.request(request as Parameters<typeof client.request>[0], {
      signal: rpcSignal,
    });
  } catch (error) {
    if (signal?.aborted) {
      throw createAbortError(abortMessage);
    }
    if (rpcTimeoutSignal.aborted) {
      throw new Error(timeoutMessage);
    }
    const detail = formatRpcError(error, parsedUrl.origin);
    throw new Error(errorPrefix ? `${errorPrefix}: ${detail}` : detail);
  }
}
