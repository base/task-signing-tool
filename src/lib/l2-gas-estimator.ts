import { Address, Hex, hexToBigInt, numberToHex, slice } from 'viem';
import { createAbortError } from './abort';
import {
  assertValidTimeoutMs,
  parsePositiveHexQuantity,
  rpcRequest,
  validateHttpRpcUrl,
} from './rpc';

export const DEFAULT_RPC_TIMEOUT_MS = 30_000;

// opaqueData layout (TransactionDeposited v0):
// abi.encodePacked(msg.value [32], _value [32], _gasLimit [8], _isCreation [1], _data [remaining])
const MIN_OPAQUE_DATA_BYTES = 73;
const VERSION_ZERO_PATTERN = /^(?:0|0x0+)$/i;
const ANSI_ESCAPE_PATTERN = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*[A-Za-z]`, 'g');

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

export type ExtractDepositOptions = {
  truncated?: boolean;
};

function extractEventBodies(output: string, eventName: string): string[] | null {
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
    if (depth !== 0) return null;
    bodies.push(output.slice(bodyStart, index - 1));
    searchFrom = index;
  }

  return bodies;
}

function parseTraceAddress(raw: string): Address | null {
  const trimmed = raw.trim();
  if (/^0x[0-9a-fA-F]{40}$/.test(trimmed)) {
    return trimmed as Address;
  }
  const labeled = trimmed.match(/^.+:\s*\[(0x[0-9a-fA-F]{40})\]$/);
  return labeled ? (labeled[1] as Address) : null;
}

function parseDepositEventBody(body: string): {
  from: Address;
  to: Address;
  version: string;
  opaqueDataRaw: string;
} | null {
  const tailMatch = body.match(/,\s*version:\s*([^\s,]+)\s*,\s*opaqueData:\s*(0x[0-9a-fA-F]+)\s*$/);
  if (!tailMatch || tailMatch.index === undefined) return null;

  const head = body.slice(0, tailMatch.index);
  const fromPrefix = head.match(/^\s*from:\s*/);
  if (!fromPrefix) return null;

  const rest = head.slice(fromPrefix[0].length);
  const fromToMatch = rest.match(
    /^([\s\S]*?(?:0x[0-9a-fA-F]{40}|\[0x[0-9a-fA-F]{40}\]))\s*,\s*to:\s*([\s\S]+)$/
  );
  if (!fromToMatch) return null;

  const from = parseTraceAddress(fromToMatch[1]);
  const to = parseTraceAddress(fromToMatch[2]);
  if (!from || !to) return null;

  return {
    from,
    to,
    version: tailMatch[1],
    opaqueDataRaw: tailMatch[2],
  };
}

export class L2GasEstimator {
  private readonly defaultTimeoutMs: number;

  constructor(options: L2GasEstimatorOptions = {}) {
    const timeoutMs = options.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
    assertValidTimeoutMs(timeoutMs);
    this.defaultTimeoutMs = timeoutMs;
  }

  /**
   * Extracts L2 transaction details from a single TransactionDeposited event in forge output.
   * The -vvvv flag is automatically added by genValidationFile when --estimate-l2-gas is enabled.
   * Format: emit TransactionDeposited(from: 0x..., to: 0x..., version: 0, opaqueData: 0x...)
   */
  extractDepositFromForgeOutput(
    forgeOutput: string,
    options: ExtractDepositOptions = {}
  ): DepositTransaction | null {
    if (options.truncated) {
      console.warn(
        'Forge output was truncated; refusing to extract TransactionDeposited event from partial output'
      );
      return null;
    }
    if (typeof forgeOutput !== 'string' || forgeOutput.length === 0) {
      console.warn('Could not find TransactionDeposited event in forge output');
      return null;
    }

    const cleanOutput = forgeOutput.replace(ANSI_ESCAPE_PATTERN, '');
    const eventBodies = extractEventBodies(cleanOutput, 'TransactionDeposited');
    if (eventBodies === null) {
      console.warn('Malformed or truncated TransactionDeposited event in forge output');
      return null;
    }
    if (eventBodies.length === 0) {
      console.warn('Could not find TransactionDeposited event in forge output');
      console.warn('This may indicate the transaction does not emit TransactionDeposited');
      return null;
    }
    if (eventBodies.length > 1) {
      console.warn(
        `Found ${eventBodies.length} TransactionDeposited events in forge output; refusing to guess a single L2_GAS_LIMIT`
      );
      return null;
    }

    const parsed = parseDepositEventBody(eventBodies[0]);
    if (!parsed) {
      console.warn('Malformed TransactionDeposited event fields in forge output');
      return null;
    }

    const { from, to, version, opaqueDataRaw } = parsed;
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
    // Skip msg.value (first 32 bytes), extract _value (32), _gasLimit (8), _isCreation (1), _data (rest)
    const value = hexToBigInt(slice(opaqueData, 32, 64));
    const gasLimit = hexToBigInt(slice(opaqueData, 64, 72));

    const isCreationHex = slice(opaqueData, 72, 73).toLowerCase();
    if (isCreationHex !== '0x00' && isCreationHex !== '0x01') {
      console.warn(`Invalid isCreation byte in opaqueData: ${isCreationHex}`);
      return null;
    }
    const isCreation = isCreationHex === '0x01';
    const data: Hex = opaqueDataBytes > MIN_OPAQUE_DATA_BYTES ? slice(opaqueData, 73) : '0x';

    return { from, to, value, gasLimit, isCreation, data };
  }

  /**
   * Estimates L2 gas using eth_estimateGas over HTTP JSON-RPC.
   */
  async estimateL2Gas(
    l2RpcUrl: string,
    deposit: DepositTransaction,
    options: EstimateL2GasOptions = {}
  ): Promise<bigint> {
    const parsedUrl = validateHttpRpcUrl(l2RpcUrl, 'L2 RPC URL');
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

    const gasHex = await rpcRequest({
      rpcUrl: l2RpcUrl,
      method: 'eth_estimateGas',
      params: [txRequest],
      timeoutMs,
      signal,
      urlLabel: 'L2 RPC URL',
      abortMessage: 'L2 gas estimation was aborted',
      timeoutMessage: `L2 gas estimation timed out after ${timeoutMs}ms`,
      errorPrefix: 'Failed to estimate L2 gas',
    });

    const gasEstimate = parsePositiveHexQuantity(gasHex, 'eth_estimateGas');

    console.log('✅ L2 gas estimation completed');
    console.log(`   Estimated gas: ${gasEstimate}`);

    return gasEstimate;
  }
}
