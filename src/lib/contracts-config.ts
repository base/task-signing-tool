import { isAddress, type Hex } from 'viem';
import { z } from 'zod';
import contractsCfg from './config/contracts.json';

export const CHAIN_ID_REGEX = /^[1-9]\d*$/;
const HEX_32_REGEX = /^0x[0-9a-fA-F]{64}$/;
const LAYOUT_NAME_REGEX = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const STORAGE_LAYOUT_REF_REGEX = /^\{\{storageLayouts\.([A-Za-z_][A-Za-z0-9_-]*)\}\}$/;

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

const RawContractCfgSchema = z
  .object({
    name: z.string().min(1),
    slots: z
      .union([
        z
          .string()
          .regex(
            STORAGE_LAYOUT_REF_REGEX,
            'Invalid slots reference: must match "{{storageLayouts.<name>}}"'
          ),
        SlotMapSchema,
      ])
      .optional(),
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
        .regex(CHAIN_ID_REGEX, 'Chain ID must be a positive numeric string without leading zeros'),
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
        if (typeof def.slots === 'string') {
          const layoutName = def.slots.match(STORAGE_LAYOUT_REF_REGEX)?.[1];
          if (!layoutName || !Object.hasOwn(data.storageLayouts, layoutName)) {
            ctx.addIssue({
              code: 'custom',
              path: ['contracts', chainId, addr, 'slots'],
              message: `Missing storageLayouts.${layoutName ?? def.slots} for ${addr} on ${chainId}`,
            });
          }
        } else if (def.slots) {
          checkDuplicateLowerKeys(
            def.slots,
            ['contracts', chainId, addr, 'slots'],
            'slot key',
            ctx
          );
        }
      }
    }
  });

function formatIssueList(
  issues: readonly z.core.$ZodIssue[],
  prefix: PropertyKey[] = []
): string[] {
  const out: string[] = [];
  for (const issue of issues) {
    const path = [...prefix, ...issue.path];
    if (issue.code === 'invalid_key') {
      out.push(...formatIssueList(issue.issues, path));
      continue;
    }
    if (issue.code === 'invalid_union') {
      const relevant = issue.errors.filter(
        branch =>
          !(branch.length === 1 && branch[0].code === 'invalid_type' && branch[0].path.length === 0)
      );
      if (relevant.length > 0) {
        for (const branch of relevant) {
          out.push(...formatIssueList(branch, path));
        }
        continue;
      }
      out.push(
        `${path.map(String).join('.') || '<root>'}: Expected a "{{storageLayouts.<name>}}" reference or a slot map object`
      );
      continue;
    }
    out.push(`${path.map(String).join('.') || '<root>'}: ${issue.message}`);
  }
  return out;
}

export type SlotElementsCfg = Readonly<z.infer<typeof SlotElementsCfgSchema>>;
export type SlotCfg = Readonly<Omit<z.infer<typeof SlotCfgSchema>, 'elements'>> & {
  readonly elements?: SlotElementsCfg;
};
export type ContractCfg = {
  readonly name: string;
  readonly slots: ReadonlyMap<Hex, SlotCfg>;
};

const resolvedContractsConfigBrand: unique symbol = Symbol('resolvedContractsConfig');

export type ResolvedContractsConfig = {
  readonly [resolvedContractsConfigBrand]: true;
};

type InternalResolvedContractsConfig = ResolvedContractsConfig & {
  readonly contracts: ReadonlyMap<string, ReadonlyMap<string, ContractCfg>>;
};

const EMPTY_SLOTS: ReadonlyMap<Hex, SlotCfg> = new Map();

let cachedBundledConfig: ResolvedContractsConfig | null = null;

function normalizeSlotMap(slots: Record<string, SlotCfg>): ReadonlyMap<Hex, SlotCfg> {
  const normalized = new Map<Hex, SlotCfg>();
  for (const [key, value] of Object.entries(slots)) {
    normalized.set(key.toLowerCase() as Hex, value);
  }
  return normalized;
}

export function resolveContractsConfig(rawConfig: unknown): ResolvedContractsConfig {
  const validated = ContractsConfigSchema.safeParse(rawConfig);
  if (!validated.success) {
    const details = formatIssueList(validated.error.issues).join('; ');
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
      if (typeof def.slots === 'string') {
        const match = def.slots.match(STORAGE_LAYOUT_REF_REGEX);
        slots = normalizedLayouts.get(match![1]) ?? EMPTY_SLOTS;
      } else if (def.slots) {
        slots = normalizeSlotMap(def.slots);
      }
      chainMap.set(addr.toLowerCase(), { name: def.name, slots });
    }
    contractsByChain.set(chainId, chainMap);
  }

  const resolved: InternalResolvedContractsConfig = {
    [resolvedContractsConfigBrand]: true,
    contracts: contractsByChain,
  };
  return resolved;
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
  return (config as InternalResolvedContractsConfig).contracts
    .get(chainId)
    ?.get(address.toLowerCase());
}
