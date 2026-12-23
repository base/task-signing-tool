import { isAddress, maxUint256, type Hex } from 'viem';
import { z } from 'zod';
import contractsCfg from './config/contracts.json';

const CHAIN_ID_REGEX = /^[1-9]\d*$/;
const HEX_32_REGEX = /^0x[0-9a-fA-F]{64}$/;
const LAYOUT_NAME_REGEX = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const STORAGE_LAYOUT_REF_REGEX = /^\{\{storageLayouts\.([A-Za-z_][A-Za-z0-9_-]*)\}\}$/;

export function isValidChainId(value: string): boolean {
  return CHAIN_ID_REGEX.test(value) && BigInt(value) <= maxUint256;
}

const SlotElementsCfgSchema = z
  .object({
    // Variable name used to label the resolved index, e.g. `_timestamps[3]`.
    label: z.string().min(1),
    // Clause appended after the label to describe what an element holds.
    summary: z.string().min(1),
    // Number of element slots to recognise, starting at `keccak256(baseSlot)`.
    maxSlots: z.number().int().positive(),
    // Elements packed into each 32-byte slot. Defaults to one element per slot.
    perSlot: z.number().int().positive().optional(),
    allowDifference: z.boolean().optional(),
  })
  .strict();

const SlotCfgSchema = z
  .object({
    summary: z.string(),
    overrideMeaning: z.string(),
    allowDifference: z.boolean(),
    allowOverrideDifference: z.boolean(),
    elements: SlotElementsCfgSchema.optional(),
  })
  .strict();

const SlotMapSchema = z.record(
  z.string().regex(HEX_32_REGEX, 'Slot key must be a 32-byte 0x-prefixed hex string'),
  SlotCfgSchema
);

type ZodIssue = z.ZodError['issues'][number];

function flattenZodIssues(
  issues: readonly ZodIssue[],
  prefix: PropertyKey[] = []
): Array<{ path: PropertyKey[]; message: string }> {
  const out: Array<{ path: PropertyKey[]; message: string }> = [];
  for (const issue of issues) {
    const path = [...prefix, ...issue.path];
    if (issue.code === 'invalid_key') {
      out.push(...flattenZodIssues(issue.issues, path));
    } else {
      out.push({ path, message: issue.message });
    }
  }
  return out;
}

type ParsedSlots =
  | { readonly kind: 'ref'; readonly layoutName: string }
  | { readonly kind: 'inline'; readonly slots: Record<string, SlotCfg> };

const RawSlotsSchema = z.unknown().transform((val, ctx): ParsedSlots | undefined => {
  if (val === undefined) return undefined;
  if (typeof val === 'string') {
    const match = val.match(STORAGE_LAYOUT_REF_REGEX);
    if (!match) {
      ctx.addIssue({
        code: 'custom',
        message: 'Invalid slots reference: must match "{{storageLayouts.<name>}}"',
      });
      return z.NEVER;
    }
    return { kind: 'ref', layoutName: match[1] };
  }
  if (typeof val === 'object' && val !== null && !Array.isArray(val)) {
    const parsed = SlotMapSchema.safeParse(val);
    if (!parsed.success) {
      for (const issue of flattenZodIssues(parsed.error.issues)) {
        ctx.addIssue({ code: 'custom', path: issue.path, message: issue.message });
      }
      return z.NEVER;
    }
    return { kind: 'inline', slots: parsed.data };
  }
  ctx.addIssue({
    code: 'custom',
    message: 'Expected a "{{storageLayouts.<name>}}" reference or a slot map object',
  });
  return z.NEVER;
});

const RawContractCfgSchema = z
  .object({
    name: z.string().min(1),
    slots: RawSlotsSchema.optional(),
  })
  .strict();

function checkDuplicateLowerKeys(
  record: Record<string, unknown>,
  basePath: (string | number)[],
  label: string,
  ctx: z.RefinementCtx
): void {
  const seen = new Set<string>();
  for (const key of Object.keys(record)) {
    const lower = key.toLowerCase();
    if (seen.has(lower)) {
      ctx.addIssue({
        code: 'custom',
        path: [...basePath, key],
        message: `Duplicate ${label} differing only in case: ${key}`,
      });
    } else {
      seen.add(lower);
    }
  }
}

const ContractsConfigSchema = z
  .object({
    contracts: z.record(
      z
        .string()
        .refine(
          isValidChainId,
          'Chain ID must be a positive uint256 decimal string without leading zeros'
        ),
      z.record(
        z
          .string()
          .refine(
            val => isAddress(val),
            'Contract address must be a valid 20-byte Ethereum address (lowercase or EIP-55 checksum)'
          ),
        RawContractCfgSchema
      )
    ),
    storageLayouts: z.record(
      z
        .string()
        .regex(
          LAYOUT_NAME_REGEX,
          'Layout name must start with a letter or underscore and contain only letters, digits, underscores, or hyphens'
        ),
      SlotMapSchema
    ),
  })
  .strict()
  .superRefine((data, ctx) => {
    for (const [layoutName, slots] of Object.entries(data.storageLayouts)) {
      checkDuplicateLowerKeys(slots, ['storageLayouts', layoutName], 'slot key', ctx);
    }

    for (const [chainId, contracts] of Object.entries(data.contracts)) {
      checkDuplicateLowerKeys(contracts, ['contracts', chainId], 'contract address', ctx);
      for (const [addr, def] of Object.entries(contracts)) {
        if (def.slots?.kind === 'ref') {
          if (!Object.hasOwn(data.storageLayouts, def.slots.layoutName)) {
            ctx.addIssue({
              code: 'custom',
              path: ['contracts', chainId, addr, 'slots'],
              message: `Missing storageLayouts.${def.slots.layoutName} for ${addr} on ${chainId}`,
            });
          }
        } else if (def.slots?.kind === 'inline') {
          checkDuplicateLowerKeys(
            def.slots.slots,
            ['contracts', chainId, addr, 'slots'],
            'slot key',
            ctx
          );
        }
      }
    }
  });

export type SlotElementsCfg = Readonly<z.infer<typeof SlotElementsCfgSchema>>;
export type SlotCfg = Readonly<Omit<z.infer<typeof SlotCfgSchema>, 'elements'>> & {
  readonly elements?: SlotElementsCfg;
};
export type ContractCfg = {
  readonly name: string;
  readonly slots: ReadonlyMap<Hex, SlotCfg>;
};

const EMPTY_SLOTS: ReadonlyMap<Hex, SlotCfg> = new Map();

function normalizeSlotMap(slots: Record<string, SlotCfg>): ReadonlyMap<Hex, SlotCfg> {
  const normalized = new Map<Hex, SlotCfg>();
  for (const [key, value] of Object.entries(slots)) {
    normalized.set(key.toLowerCase() as Hex, value);
  }
  return normalized;
}

export class ResolvedContractsConfig {
  readonly #contracts: ReadonlyMap<string, ReadonlyMap<string, ContractCfg>>;

  private constructor(contracts: ReadonlyMap<string, ReadonlyMap<string, ContractCfg>>) {
    this.#contracts = contracts;
  }

  static fromRaw(rawConfig: unknown): ResolvedContractsConfig {
    const validated = ContractsConfigSchema.safeParse(rawConfig);
    if (!validated.success) {
      const details = flattenZodIssues(validated.error.issues)
        .map(issue => `${issue.path.map(String).join('.') || '<root>'}: ${issue.message}`)
        .join('; ');
      throw new Error(`Invalid contracts.json: ${details}`, { cause: validated.error });
    }

    const parsed = validated.data;
    const normalizedLayouts = new Map<string, ReadonlyMap<Hex, SlotCfg>>();
    for (const [layoutName, slots] of Object.entries(parsed.storageLayouts)) {
      normalizedLayouts.set(layoutName, normalizeSlotMap(slots));
    }

    const contractsByChain = new Map<string, ReadonlyMap<string, ContractCfg>>();
    for (const [chainId, contracts] of Object.entries(parsed.contracts)) {
      const chainMap = new Map<string, ContractCfg>();
      for (const [addr, def] of Object.entries(contracts)) {
        let slots: ReadonlyMap<Hex, SlotCfg> = EMPTY_SLOTS;
        if (def.slots?.kind === 'ref') {
          const layout = normalizedLayouts.get(def.slots.layoutName);
          if (!layout) {
            throw new Error(
              `Missing storageLayouts.${def.slots.layoutName} for ${addr} on ${chainId}`
            );
          }
          slots = layout;
        } else if (def.slots?.kind === 'inline') {
          slots = normalizeSlotMap(def.slots.slots);
        }
        chainMap.set(addr.toLowerCase(), { name: def.name, slots });
      }
      contractsByChain.set(chainId, chainMap);
    }

    return new ResolvedContractsConfig(contractsByChain);
  }

  lookup(chainId: string, address: string): ContractCfg | undefined {
    return this.#contracts.get(chainId)?.get(address.toLowerCase());
  }
}

let cachedBundledConfig: ResolvedContractsConfig | null = null;

export function resolveContractsConfig(rawConfig: unknown): ResolvedContractsConfig {
  return ResolvedContractsConfig.fromRaw(rawConfig);
}

export function loadBundledContractsConfig(): ResolvedContractsConfig {
  if (!cachedBundledConfig) {
    cachedBundledConfig = resolveContractsConfig(contractsCfg);
  }
  return cachedBundledConfig;
}

export function lookupContract(
  config: ResolvedContractsConfig,
  chainId: string,
  address: string
): ContractCfg | undefined {
  return config.lookup(chainId, address);
}
