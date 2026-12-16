import { createPublicClient, http, Hex, Address, slice, hexToBigInt, hexToBool } from 'viem';
import { createAbortError } from './abort';

export const DEFAULT_RPC_TIMEOUT_MS = 30_000;

// opaqueData layout (TransactionDeposited v0):
// abi.encodePacked(msg.value [32], _value [32], _gasLimit [8], _isCreation [1], _data [remaining])
const MIN_OPAQUE_DATA_BYTES = 73;
const ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;
const HEX_PATTERN = /^0x[0-9a-fA-F]+$/;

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
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError(`Invalid RPC timeoutMs: ${timeoutMs}. Must be a positive finite number.`);
  }
}

function assertValidRpcUrl(rpcUrl: string): void {
  let parsed: URL;
  try {
    parsed = new URL(rpcUrl);
  } catch {
    throw new Error(`Invalid L2 RPC URL: ${rpcUrl}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid L2 RPC URL protocol "${parsed.protocol}": must be http: or https:`);
  }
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
      const eventMatch = forgeOutput.match(/emit TransactionDeposited\(([^)]*)\)/);
      if (!eventMatch) {
        console.warn('Could not find TransactionDeposited event in forge output');
        console.warn('This may indicate the transaction does not emit TransactionDeposited');
        return null;
      }

      const eventBody = eventMatch[1];

      // Extract 'from' address (L2 sender, already aliased if needed)
      const fromMatch = eventBody.match(/\bfrom:\s*(0x[^\s,)]+)/);
      if (!fromMatch || !ADDRESS_PATTERN.test(fromMatch[1])) {
        console.warn('Could not extract valid "from" address from TransactionDeposited event');
        return null;
      }
      const from = fromMatch[1] as Address;

      // Extract 'to' address (L2 target)
      const toMatch = eventBody.match(/\bto:\s*(0x[^\s,)]+)/);
      if (!toMatch || !ADDRESS_PATTERN.test(toMatch[1])) {
        console.warn('Could not extract valid "to" address from TransactionDeposited event');
        return null;
      }
      const to = toMatch[1] as Address;

      const versionMatch = eventBody.match(/\bversion:\s*([^\s,)]+)/);
      if (versionMatch && versionMatch[1] !== '0' && versionMatch[1] !== '0x0') {
        console.warn(`Unsupported TransactionDeposited version: ${versionMatch[1]}`);
        return null;
      }

      // Extract opaqueData hex string
      const opaqueDataMatch = eventBody.match(/\bopaqueData:\s*(0x[^\s,)]*)/);
      if (!opaqueDataMatch) {
        console.warn('Could not extract opaqueData from TransactionDeposited event');
        return null;
      }

      const opaqueDataRaw = opaqueDataMatch[1];
      if (!HEX_PATTERN.test(opaqueDataRaw) || (opaqueDataRaw.length - 2) % 2 !== 0) {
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
      const isCreation = hexToBool(isCreationHex as Hex);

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
    assertValidRpcUrl(l2RpcUrl);
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    assertValidTimeoutMs(timeoutMs);
    const { signal } = options;

    if (signal?.aborted) {
      throw createAbortError('L2 gas estimation was aborted', { cause: signal.reason });
    }

    console.log('🔧 Estimating L2 gas with viem...');
    console.log(`   L2 RPC: ${l2RpcUrl}`);
    console.log(`   From: ${deposit.from}`);
    console.log(`   Target: ${deposit.to}`);
    console.log(`   Value: ${deposit.value}`);
    console.log(`   Calldata length: ${deposit.data.length} chars`);

    // Drive timeout + caller cancellation through a single AbortSignal so viem's internal timer
    // cannot diverge from caller cancellation or allow retries to exceed the timeout budget.
    const rpcTimeoutSignal = AbortSignal.timeout(timeoutMs);
    const rpcSignal = signal ? AbortSignal.any([signal, rpcTimeoutSignal]) : rpcTimeoutSignal;

    const l2Client = createPublicClient({
      transport: http(l2RpcUrl, {
        timeout: 0,
        fetchOptions: { signal: rpcSignal },
      }),
    });

    try {
      const gasEstimate = await l2Client.estimateGas({
        account: deposit.from,
        to: deposit.isCreation ? undefined : deposit.to,
        value: deposit.value,
        data: deposit.data,
      });

      console.log('✅ L2 gas estimation completed');
      console.log(`   Estimated gas: ${gasEstimate}`);

      return gasEstimate;
    } catch (error) {
      if (signal?.aborted) {
        throw createAbortError('L2 gas estimation was aborted', { cause: error });
      }
      if (rpcTimeoutSignal.aborted) {
        throw new Error(`L2 gas estimation timed out after ${timeoutMs}ms`, { cause: error });
      }
      console.error('❌ L2 gas estimation failed:', error);
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to estimate L2 gas: ${message}`, { cause: error });
    }
  }
}
