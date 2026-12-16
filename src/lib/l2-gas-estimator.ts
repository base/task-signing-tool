import { createPublicClient, http, Hex, Address, slice, hexToBigInt, numberToHex } from 'viem';
import { createAbortError } from './abort';

export const DEFAULT_RPC_TIMEOUT_MS = 30_000;
export const MAX_RPC_TIMEOUT_MS = 2_147_483_647;

// opaqueData layout (TransactionDeposited v0):
// abi.encodePacked(msg.value [32], _value [32], _gasLimit [8], _isCreation [1], _data [remaining])
const MIN_OPAQUE_DATA_BYTES = 73;
const HEX_PATTERN = /^0x[0-9a-fA-F]+$/;
const VERSION_ZERO_PATTERN = /^(?:0|0x0+)$/i;
// Anchored full-body match for TransactionDeposited(from, to, version, opaqueData),
// accepting either `0x<40 hex>` or Foundry labeled `<label>: [0x<40 hex>]` addresses.
const DEPOSIT_EVENT_BODY_PATTERN =
  /^\s*from:\s*(?:(?:[^[\]]*?):\s*\[(0x[0-9a-fA-F]{40})\]|(0x[0-9a-fA-F]{40}))\s*,\s*to:\s*(?:(?:[^[\]]*?):\s*\[(0x[0-9a-fA-F]{40})\]|(0x[0-9a-fA-F]{40}))\s*,\s*version:\s*([^\s,]+)\s*,\s*opaqueData:\s*(0x[0-9a-fA-F]+)\s*$/;

export type DepositTransaction = {
  from: Address;
  to: Address;
  value: bigint;
  gasLimit: bigint;
  isCreation: boolean;
  data: Hex;
};

export type L2GasEstimatorOptions = {
  timeoutMs?: number;
};

export type EstimateL2GasOptions = {
  timeoutMs?: number;
  signal?: AbortSignal;
};

function assertValidTimeoutMs(timeoutMs: number): void {
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_RPC_TIMEOUT_MS) {
    throw new RangeError(
      `Invalid RPC timeoutMs: ${timeoutMs}. Must be a positive integer up to ${MAX_RPC_TIMEOUT_MS}.`
    );
  }
}

export function validateL2RpcUrl(rpcUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rpcUrl);
  } catch {
    throw new Error('Invalid L2 RPC URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Invalid L2 RPC URL protocol: must be http: or https:');
  }
  return parsed;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function safeDecodeUriComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function sanitizeRpcErrorMessage(message: string, rpcUrl: string, parsedUrl: URL): string {
  const origin = parsedUrl.origin;
  let sanitized = message;
  if (rpcUrl !== origin) {
    sanitized = sanitized.replaceAll(rpcUrl, origin);
  }
  if (parsedUrl.href !== origin && parsedUrl.href !== rpcUrl) {
    sanitized = sanitized.replaceAll(parsedUrl.href, origin);
  }
  // Redact URL variants rewritten by viem/fetch (e.g. stripped basic-auth credentials,
  // rewritten query parameters such as ?token=redacted, or explicit default ports).
  const hostPattern = parsedUrl.port
    ? escapeRegExp(parsedUrl.host)
    : `${escapeRegExp(parsedUrl.hostname)}(?::${parsedUrl.protocol === 'https:' ? '443' : '80'})?`;
  const hostUrlPattern = new RegExp(
    `${escapeRegExp(parsedUrl.protocol)}//(?:[^\\s/@"'<>]+@)?${hostPattern}(?:[/?#][^\\s"'<>\`]*)?`,
    'gi'
  );
  sanitized = sanitized.replace(hostUrlPattern, origin);

  // Also redact secret URL components (path, query, credentials) if an upstream server echoes
  // only a fragment such as "Cannot POST /v2/secret-key" without the full URL.
  const secretFragments = new Set<string>();
  const addFragment = (value: string) => {
    if (value.length > 0) {
      secretFragments.add(value);
      const decoded = safeDecodeUriComponent(value);
      if (decoded.length > 0) secretFragments.add(decoded);
    }
  };
  if (parsedUrl.pathname.length > 1) {
    addFragment(parsedUrl.pathname + parsedUrl.search);
    addFragment(parsedUrl.pathname);
    for (const segment of parsedUrl.pathname.split('/')) {
      if (segment.length >= 6) addFragment(segment);
    }
  }
  if (parsedUrl.search.length > 1) {
    addFragment(parsedUrl.search);
    for (const [key, value] of parsedUrl.searchParams) {
      if (value.length > 0) {
        addFragment(`${key}=${value}`);
        if (value.length >= 6) addFragment(value);
      }
    }
  }
  addFragment(parsedUrl.password);
  addFragment(parsedUrl.username);

  for (const fragment of Array.from(secretFragments).sort((a, b) => b.length - a.length)) {
    sanitized = sanitized.replaceAll(fragment, '<redacted>');
  }
  return sanitized;
}

function extractEventBodies(output: string, eventName: string): string[] {
  const prefix = `emit ${eventName}(`;
  const bodies: string[] = [];
  let searchFrom = 0;

  while (searchFrom < output.length) {
    const start = output.indexOf(prefix, searchFrom);
    if (start === -1) break;
    const bodyStart = start + prefix.length;
    let depth = 1;
    let index = bodyStart;
    while (index < output.length && depth > 0) {
      if (output[index] === '(') depth += 1;
      else if (output[index] === ')') depth -= 1;
      index += 1;
    }
    if (depth !== 0) break;
    bodies.push(output.slice(bodyStart, index - 1));
    searchFrom = index;
  }

  return bodies;
}

export class L2GasEstimator {
  private readonly defaultTimeoutMs: number;

  constructor(options: L2GasEstimatorOptions = {}) {
    const timeoutMs = options.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
    assertValidTimeoutMs(timeoutMs);
    this.defaultTimeoutMs = timeoutMs;
  }

  /**
   * Extracts L2 transaction details from TransactionDeposited event in forge output
   * The -vvvv flag is automatically added by genValidationFile when --estimate-l2-gas is enabled
   * Format: emit TransactionDeposited(from: 0x..., to: 0x..., version: 0, opaqueData: 0x...)
   */
  extractDepositFromForgeOutput(forgeOutput: string): DepositTransaction | null {
    try {
      if (typeof forgeOutput !== 'string' || forgeOutput.length === 0) {
        console.warn('Could not find TransactionDeposited event in forge output');
        return null;
      }

      // Look for TransactionDeposited event in forge output with -vvvv verbosity
      // Format: emit TransactionDeposited(from: 0x..., to: 0x..., version: 0, opaqueData: 0x...)
      const eventBodies = extractEventBodies(forgeOutput, 'TransactionDeposited');
      if (eventBodies.length === 0) {
        console.warn('Could not find TransactionDeposited event in forge output');
        console.warn('This may indicate the transaction does not emit TransactionDeposited');
        return null;
      }
      if (eventBodies.length > 1) {
        console.warn(
          `Found ${eventBodies.length} TransactionDeposited events in forge output; estimating gas for the first event only`
        );
      }

      const eventMatch = eventBodies[0].match(DEPOSIT_EVENT_BODY_PATTERN);
      if (!eventMatch) {
        console.warn('Malformed TransactionDeposited event fields in forge output');
        return null;
      }

      const from = (eventMatch[1] ?? eventMatch[2]) as Address;
      const to = (eventMatch[3] ?? eventMatch[4]) as Address;
      const version = eventMatch[5];
      const opaqueDataRaw = eventMatch[6];

      // Require supported TransactionDeposited version (v0)
      if (!VERSION_ZERO_PATTERN.test(version)) {
        console.warn(`Unsupported TransactionDeposited version: ${version}`);
        return null;
      }

      if ((opaqueDataRaw.length - 2) % 2 !== 0) {
        console.warn('Malformed opaqueData hex string in TransactionDeposited event');
        return null;
      }

      const opaqueData = opaqueDataRaw as Hex;
      const opaqueDataBytes = (opaqueData.length - 2) / 2;
      if (opaqueDataBytes < MIN_OPAQUE_DATA_BYTES) {
        console.warn(
          `opaqueData is too short: expected at least ${MIN_OPAQUE_DATA_BYTES} bytes, got ${opaqueDataBytes}`
        );
        return null;
      }

      // Decode opaqueData: abi.encodePacked(msg.value, _value, _gasLimit, _isCreation, _data)
      // Note: We cannot use viem's decodeAbiParameters here because encodePacked removes padding
      // and type information, so we must manually decode by byte offsets:
      // msg.value: uint256 (32 bytes)
      // _value: uint256 (32 bytes)
      // _gasLimit: uint64 (8 bytes)
      // _isCreation: bool (1 byte)
      // _data: bytes (remaining)

      // Skip msg.value (first 32 bytes), extract _value (next 32 bytes)
      const value = hexToBigInt(slice(opaqueData, 32, 64));

      // Extract _gasLimit (8 bytes)
      const gasLimit = hexToBigInt(slice(opaqueData, 64, 72));

      // Extract _isCreation (1 byte)
      const isCreationHex = slice(opaqueData, 72, 73).toLowerCase();
      if (isCreationHex !== '0x00' && isCreationHex !== '0x01') {
        console.warn(`Invalid isCreation byte in opaqueData: ${isCreationHex}`);
        return null;
      }
      const isCreation = isCreationHex === '0x01';

      // Extract _data (remaining bytes; handle exact 73-byte payload with empty calldata)
      const data: Hex = opaqueDataBytes > MIN_OPAQUE_DATA_BYTES ? slice(opaqueData, 73) : '0x';

      return {
        from,
        to,
        value,
        gasLimit,
        isCreation,
        data,
      };
    } catch (error) {
      console.error('Failed to extract deposit from forge output:', error);
      return null;
    }
  }

  /**
   * Estimates L2 gas using viem's estimateGas
   */
  async estimateL2Gas(
    l2RpcUrl: string,
    deposit: DepositTransaction,
    options: EstimateL2GasOptions = {}
  ): Promise<bigint> {
    const parsedUrl = validateL2RpcUrl(l2RpcUrl);
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    assertValidTimeoutMs(timeoutMs);
    const { signal } = options;

    if (signal?.aborted) {
      throw createAbortError('L2 gas estimation was aborted');
    }

    console.log('🔧 Estimating L2 gas with viem...');
    console.log(`   L2 RPC: ${parsedUrl.origin}`);
    console.log(`   From: ${deposit.from}`);
    console.log(`   Target: ${deposit.isCreation ? '<contract creation>' : deposit.to}`);
    console.log(`   Value: ${deposit.value}`);
    console.log(`   Calldata length: ${deposit.data.length} chars`);

    // Disable viem's internal timer and pass a single combined signal to client.request() so both
    // in-flight fetches and retry backoff delays honor timeoutMs and caller cancellation.
    const rpcTimeoutSignal = AbortSignal.timeout(timeoutMs);
    const rpcSignal = signal ? AbortSignal.any([signal, rpcTimeoutSignal]) : rpcTimeoutSignal;

    const l2Client = createPublicClient({
      transport: http(l2RpcUrl, { timeout: 0 }),
    });

    const txRequest: {
      from: Address;
      to?: Address;
      value: Hex;
      data: Hex;
    } = {
      from: deposit.from,
      ...(deposit.isCreation ? {} : { to: deposit.to }),
      value: numberToHex(deposit.value),
      data: deposit.data,
    };

    try {
      const gasHex = (await l2Client.request(
        { method: 'eth_estimateGas', params: [txRequest] },
        { signal: rpcSignal }
      )) as unknown;
      if (typeof gasHex !== 'string' || !HEX_PATTERN.test(gasHex)) {
        throw new Error('Invalid eth_estimateGas response: expected positive hex quantity');
      }
      const gasEstimate = hexToBigInt(gasHex as Hex);
      if (gasEstimate <= BigInt(0)) {
        throw new Error('Invalid eth_estimateGas response: expected positive hex quantity');
      }

      console.log('✅ L2 gas estimation completed');
      console.log(`   Estimated gas: ${gasEstimate}`);

      return gasEstimate;
    } catch (error) {
      if (signal?.aborted) {
        throw createAbortError('L2 gas estimation was aborted');
      }
      if (rpcTimeoutSignal.aborted) {
        throw new Error(`L2 gas estimation timed out after ${timeoutMs}ms`);
      }
      const rawMessage = error instanceof Error ? error.message : String(error);
      const message = sanitizeRpcErrorMessage(rawMessage, l2RpcUrl, parsedUrl);
      throw new Error(`Failed to estimate L2 gas: ${message}`);
    }
  }
}
