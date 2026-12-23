import {
  decodeAbiParameters,
  getAddress,
  hashDomain,
  hashStruct,
  maxUint256,
  type Hex,
  type TypedData,
} from 'viem';
import { z } from 'zod';

// Trezor Core devices (Model T, Safe 3/5) cannot blind-sign a domain/message hash pair;
// they need the full EIP-712 typed data. This module turns the SafeTx emitted by the task
// simulation into typed data and refuses to return anything whose hashes differ from the
// hashes the signer validated.

const ADDRESS_PATTERN = /^0x[a-fA-F0-9]{40}$/;
const UINT_PATTERN = /^\d+$/;
const HEX_BYTES_PATTERN = /^0x([a-fA-F0-9]{2})*$/;

const AddressSchema = z.string().regex(ADDRESS_PATTERN, 'must be a 0x-prefixed address');
const UintSchema = z
  .string()
  .regex(UINT_PATTERN, 'must be a decimal integer string')
  // zod keeps running refinements after a failed regex, so guard BigInt() against non-digits.
  .refine(v => !UINT_PATTERN.test(v) || BigInt(v) <= maxUint256, 'must fit in uint256');

export const SafeTxTypedDataSchema = z
  .object({
    domain: z
      .object({
        // Omitted for Safe < 1.3.0, whose domain only contains verifyingContract.
        chainId: UintSchema.optional(),
        verifyingContract: AddressSchema,
      })
      .strict(),
    message: z
      .object({
        to: AddressSchema,
        value: UintSchema,
        data: z.string().regex(HEX_BYTES_PATTERN, 'must be 0x-prefixed hex bytes'),
        operation: z.union([z.literal(0), z.literal(1)]),
        safeTxGas: UintSchema,
        baseGas: UintSchema,
        gasPrice: UintSchema,
        gasToken: AddressSchema,
        refundReceiver: AddressSchema,
        nonce: UintSchema,
      })
      .strict(),
  })
  .strict();

export type SafeTxTypedData = z.infer<typeof SafeTxTypedDataSchema>;

const SAFE_TX_TYPE = [
  { name: 'to', type: 'address' },
  { name: 'value', type: 'uint256' },
  { name: 'data', type: 'bytes' },
  { name: 'operation', type: 'uint8' },
  { name: 'safeTxGas', type: 'uint256' },
  { name: 'baseGas', type: 'uint256' },
  { name: 'gasPrice', type: 'uint256' },
  { name: 'gasToken', type: 'address' },
  { name: 'refundReceiver', type: 'address' },
  { name: 'nonce', type: 'uint256' },
] as const;

function domainType(typedData: SafeTxTypedData) {
  return typedData.domain.chainId === undefined
    ? [{ name: 'verifyingContract', type: 'address' }]
    : [
        { name: 'chainId', type: 'uint256' },
        { name: 'verifyingContract', type: 'address' },
      ];
}

function requireAddress(value: string, field: string): string {
  if (!ADDRESS_PATTERN.test(value)) {
    throw new Error(`Invalid ${field}: must be a 0x-prefixed address`);
  }
  return value;
}

function requireHexBytes(value: string, field: string): string {
  if (!HEX_BYTES_PATTERN.test(value)) {
    throw new Error(`Invalid ${field}: must be 0x-prefixed hex bytes`);
  }
  return value;
}

function toHexUint(v: string): string {
  if (!UINT_PATTERN.test(v)) {
    throw new Error(`Invalid uint256: ${v}`);
  }
  const n = BigInt(v);
  if (n > maxUint256) {
    throw new Error('Invalid uint256: exceeds maxUint256');
  }
  return `0x${n.toString(16)}`;
}

/**
 * Full eth_signTypedData_v4 JSON, as consumed by `eip712sign --trezor --data`.
 *
 * Integers are sent as 0x-hex strings. base/usbwallet before v0.1.2 (eip712sign before v0.0.16)
 * decoded message integer strings as hex and sent the domain chainId as 0; hex strings avoid the
 * first problem and read the same way in go-ethereum, which computes the expected hash.
 */
export function toEip712Json(typedData: SafeTxTypedData) {
  const { domain, message } = typedData;
  if (message.operation !== 0 && message.operation !== 1) {
    throw new Error(`SafeTx operation must be 0 or 1, got ${message.operation}`);
  }
  return {
    types: { EIP712Domain: domainType(typedData), SafeTx: SAFE_TX_TYPE },
    primaryType: 'SafeTx',
    domain: {
      ...(domain.chainId === undefined ? {} : { chainId: toHexUint(domain.chainId) }),
      verifyingContract: requireAddress(domain.verifyingContract, 'domain.verifyingContract'),
    },
    message: {
      to: requireAddress(message.to, 'message.to'),
      value: toHexUint(message.value),
      data: requireHexBytes(message.data, 'message.data'),
      operation: message.operation === 1 ? 1 : 0,
      safeTxGas: toHexUint(message.safeTxGas),
      baseGas: toHexUint(message.baseGas),
      gasPrice: toHexUint(message.gasPrice),
      gasToken: requireAddress(message.gasToken, 'message.gasToken'),
      refundReceiver: requireAddress(message.refundReceiver, 'message.refundReceiver'),
      nonce: toHexUint(message.nonce),
    },
  };
}

export function hashSafeTxTypedData(typedData: SafeTxTypedData): {
  domainHash: Hex;
  messageHash: Hex;
} {
  const { domain, message } = typedData;
  // Widened to TypedData: the domain shape is only known at runtime (legacy vs >= 1.3.0).
  const types: TypedData = { EIP712Domain: domainType(typedData), SafeTx: SAFE_TX_TYPE };
  const domainHash = hashDomain({
    domain: {
      ...(domain.chainId === undefined ? {} : { chainId: BigInt(domain.chainId) }),
      verifyingContract: domain.verifyingContract as Hex,
    },
    types,
  });
  const messageHash = hashStruct({
    primaryType: 'SafeTx',
    types,
    data: {
      ...message,
      value: BigInt(message.value),
      safeTxGas: BigInt(message.safeTxGas),
      baseGas: BigInt(message.baseGas),
      gasPrice: BigInt(message.gasPrice),
      nonce: BigInt(message.nonce),
    },
  });
  return { domainHash, messageHash };
}

export function safeTxTypedDataMatches(
  typedData: SafeTxTypedData,
  expected: { domainHash: string; messageHash: string }
): boolean {
  const actual = hashSafeTxTypedData(typedData);
  return (
    actual.domainHash.toLowerCase() === expected.domainHash.toLowerCase() &&
    actual.messageHash.toLowerCase() === expected.messageHash.toLowerCase()
  );
}

export class SafeTxDecodeError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'SafeTxDecodeError';
  }
}

/**
 * Decodes the `safeTx` field of stateDiff.json (hex-encoded `abi.encode(SafeTx)` struct) and
 * builds typed data for `safe` on `chainId`. Tries the Safe >= 1.3.0 domain first, then the
 * legacy domain. Throws unless the result hashes to the given domain/message hashes.
 */
export function buildSafeTxTypedData(params: {
  encodedSafeTx: string;
  safe: string;
  chainId: string;
  domainHash: string;
  messageHash: string;
}): SafeTxTypedData {
  let tx;
  try {
    [tx] = decodeAbiParameters(
      [{ type: 'tuple', components: SAFE_TX_TYPE.map(f => ({ ...f })) }],
      params.encodedSafeTx as Hex
    );
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new SafeTxDecodeError(detail, { cause: err });
  }

  const message: SafeTxTypedData['message'] = {
    to: getAddress(tx.to),
    value: tx.value.toString(),
    data: tx.data,
    operation: tx.operation === 1 ? 1 : 0,
    safeTxGas: tx.safeTxGas.toString(),
    baseGas: tx.baseGas.toString(),
    gasPrice: tx.gasPrice.toString(),
    gasToken: getAddress(tx.gasToken),
    refundReceiver: getAddress(tx.refundReceiver),
    nonce: tx.nonce.toString(),
  };
  if (tx.operation > 1) {
    throw new Error(`SafeTx operation must be 0 or 1, got ${tx.operation}`);
  }

  const verifyingContract = getAddress(params.safe);
  const candidates: SafeTxTypedData[] = [
    { domain: { chainId: params.chainId, verifyingContract }, message },
    { domain: { verifyingContract }, message },
  ];
  const match = candidates.find(c => safeTxTypedDataMatches(c, params));
  if (!match) {
    throw new Error(
      'SafeTx emitted by the task simulation does not hash to the domain/message hashes being signed'
    );
  }
  return match;
}
