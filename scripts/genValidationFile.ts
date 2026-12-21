import { StateDiffClient } from '@/lib/state-diff';
import {
  ensureForgeVerbosity,
  formatForgeCommand,
  parseForgeCommand,
  setForgeCommandEnv,
} from '@/lib/forge-command';
import { findContractDeploymentsRootFrom } from '@/lib/task-catalog';
import { runWithShutdownSignals } from '@/lib/shutdown-signals';
import { isAbortError, throwIfAborted } from '@/lib/abort';
import { L2GasEstimator } from '@/lib/l2-gas-estimator';
import { validateHttpRpcUrl } from '@/lib/rpc';
import { writeFileSync, mkdirSync } from 'fs';
import path from 'path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { generateDeviceCertificate, readLocalTaskCreatorIdentity } from './genTaskOriginSig';

function parseStrictInt(value: string): number {
  return /^\d+$/.test(value) ? Number.parseInt(value, 10) : Number.NaN;
}

const creatorEmailSchema = z.email();

function parseCreatorEmail(email: string): string {
  const trimmed = email.trim();
  const parsed = creatorEmailSchema.safeParse(trimmed);
  if (!parsed.success) {
    throw new Error('Invalid --creator-email value. Expected a valid email address.');
  }
  return parsed.data;
}

async function resolveTaskCreatorIdentity(
  creatorEmail?: string,
  signal?: AbortSignal
): Promise<string> {
  throwIfAborted(signal, 'Task creator identity lookup was aborted.');

  if (creatorEmail !== undefined) {
    console.log('🔐 Using task creator identity from --creator-email');
    return creatorEmail;
  }

  const local = await readLocalTaskCreatorIdentity(undefined, { signal });
  if (local.status === 'valid') {
    console.log(`🔐 Reusing valid local device certificate (${local.certPath})`);
    console.log(`  Identity: ${local.identity}`);
    return local.identity;
  }
  if (local.status === 'skipped') {
    console.log(`ℹ️  Skipping local device certificate (${local.certPath}): ${local.reason}`);
  }

  const { identity } = await generateDeviceCertificate(undefined, { signal });
  return identity;
}

function printUsage(): void {
  const msg = `
Generate a validation JSON file from a forge run output.

Usage:
  tsx scripts/genValidationFile.ts --rpc-url <URL> --workdir <DIR> --forge-cmd "<CMD>" [--ledger-id <ID>] [--creator-email <EMAIL>] [--out <FILE>]

Required flags:
  --rpc-url, -r     HTTPS RPC URL used to resolve chainId for decoding
  --workdir, -w     Directory containing stateDiff.json (and where forge will run)
  --forge-cmd, -f   Full forge command to execute (quoted); e.g. "forge script ... --json"

Optional flags:
  --ledger-id, -l      Ledger account index to use in the validation JSON (defaults to 0)
  --out, -o            Output file path for the resulting JSON (defaults to stdout)
  --creator-email <email> Task creator email for taskOriginConfig (skips local cert lookup/minting)
  --estimate-l2-gas    Enable L2 gas estimation (automatically adds -vvvv to forge command)
  --l2-rpc-url <url>   L2 RPC URL for gas estimation (required with --estimate-l2-gas)
  --l2-gas-buffer      Buffer percentage to add to estimated L2 gas (defaults to 20)
  --help, -h           Show this help message

Examples:
  # Basic validation file generation
  tsx scripts/genValidationFile.ts \
    --rpc-url https://mainnet.example \
    --workdir active/evm \
    --forge-cmd "forge script script/Simulate.s.sol:Simulate --sig 'run()' --sender 0xabc --json" \
    --out active/evm/tasks/<task-id>/config/<network>/validations/base-sc.json

  # With L2 gas estimation for deposit transactions (-vvvv is added automatically)
  tsx scripts/genValidationFile.ts \
    --rpc-url https://mainnet.example \
    --workdir active/evm \
    --forge-cmd "forge script script/MyDeposit.s.sol:MyDeposit --sig 'run()' --sender 0xabc --json" \
    --estimate-l2-gas \
    --l2-rpc-url https://base-mainnet.example \
    --l2-gas-buffer 25 \
    --out active/evm/tasks/<task-id>/config/<network>/validations/base-sc.json
`;
  console.log(msg);
}

async function main() {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    options: {
      'rpc-url': { type: 'string', short: 'r' },
      workdir: { type: 'string', short: 'w' },
      'forge-cmd': { type: 'string', short: 'f' },
      'ledger-id': { type: 'string', short: 'l' },
      out: { type: 'string', short: 'o' },
      'creator-email': { type: 'string' },
      'estimate-l2-gas': { type: 'boolean' },
      'l2-rpc-url': { type: 'string' },
      'l2-gas-buffer': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });

  if (positionals.length > 0) {
    console.warn(`Ignoring positional args: ${positionals.join(', ')}`);
  }

  if (values.help) {
    printUsage();
    return;
  }

  const rpcUrl = values['rpc-url'] ?? '';
  const workdirFlag = values.workdir ?? '';
  const forgeCmdFlag = values['forge-cmd'] ?? '';
  const ledgerIdFlag = values['ledger-id'];
  const outFlag = values.out;
  const creatorEmailFlag = values['creator-email'];
  const estimateL2Gas = values['estimate-l2-gas'] ?? false;
  const l2RpcUrl = values['l2-rpc-url'];
  const l2GasBufferFlag = values['l2-gas-buffer'];

  if (!rpcUrl || !workdirFlag || !forgeCmdFlag) {
    console.error('Missing required flags.');
    printUsage();
    process.exitCode = 1;
    return;
  }

  try {
    validateHttpRpcUrl(rpcUrl, 'RPC URL');
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
    return;
  }

  let l2GasBuffer = 20;
  if (estimateL2Gas) {
    if (!l2RpcUrl) {
      console.error('--l2-rpc-url is required when using --estimate-l2-gas');
      process.exitCode = 1;
      return;
    }
    try {
      validateHttpRpcUrl(l2RpcUrl, 'L2 RPC URL');
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
      return;
    }
    l2GasBuffer = l2GasBufferFlag === undefined ? 20 : parseStrictInt(l2GasBufferFlag);
    if (!Number.isInteger(l2GasBuffer) || l2GasBuffer < 0 || l2GasBuffer > 100) {
      console.error('--l2-gas-buffer must be an integer between 0 and 100');
      process.exitCode = 1;
      return;
    }
  }

  const workdir = path.resolve(process.cwd(), workdirFlag);

  const ledgerId = ledgerIdFlag === undefined ? 0 : parseStrictInt(ledgerIdFlag);

  if (!Number.isSafeInteger(ledgerId) || ledgerId < 0) {
    console.error('--ledger-id must be a non-negative integer');
    process.exitCode = 1;
    return;
  }

  let creatorEmail: string | undefined;
  if (creatorEmailFlag !== undefined) {
    try {
      creatorEmail = parseCreatorEmail(creatorEmailFlag);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
      return;
    }
  }

  let forgeCmd = parseForgeCommand(forgeCmdFlag);

  // If L2 gas estimation is enabled, ensure -vvvv flag is present for event output
  if (estimateL2Gas) {
    const withVerbosity = ensureForgeVerbosity(forgeCmd, 4);
    if (withVerbosity.added) {
      console.log('📝 Ensuring -vvvv verbosity on forge command for event output');
    }
    forgeCmd = withVerbosity.command;
  }

  // Standby tasks live under `<repo>/standby/evm/...` and are run with `--workdir <repo>/active/evm`.
  const allowedDir = findContractDeploymentsRootFrom(workdir) ?? workdir;

  const runResult = await runWithShutdownSignals(async signal => {
    const sdc = new StateDiffClient(ledgerId, allowedDir);
    const { result, forgeOutput, forgeOutputTruncated } = await sdc.simulate(
      rpcUrl,
      forgeCmd.parts,
      workdir,
      { signal }
    );

    // Optionally estimate L2 gas for deposit transactions
    let resultWithL2Gas = result;
    if (estimateL2Gas && l2RpcUrl) {
      console.log('\n📊 L2 Gas Estimation enabled');

      try {
        const estimator = new L2GasEstimator();

        // Extract deposit transaction from TransactionDeposited event in forge output
        const deposit = estimator.extractDepositFromForgeOutput(forgeOutput, {
          truncated: forgeOutputTruncated,
        });

        if (!deposit) {
          console.error('❌ Could not extract TransactionDeposited event from forge output');
          console.log('⚠️  Continuing without L2 gas estimation');
        } else {
          // Estimate L2 gas using viem under shutdown signal handling
          const gasUsed = await estimator.estimateL2Gas(l2RpcUrl, deposit, { signal });

          const recommendedGasLimit = (gasUsed * BigInt(100 + l2GasBuffer)) / BigInt(100);

          console.log(`\n✅ L2 Gas Estimation Complete:`);
          console.log(`   Estimated gas: ${gasUsed}`);
          console.log(`   Buffer: ${l2GasBuffer}%`);
          console.log(`   Recommended L2_GAS_LIMIT: ${recommendedGasLimit}`);

          // Set or replace L2_GAS_LIMIT in the command's env prefix so an existing assignment cannot shadow it
          const updatedCmd = formatForgeCommand(
            setForgeCommandEnv(forgeCmd, 'L2_GAS_LIMIT', recommendedGasLimit.toString())
          );

          resultWithL2Gas = {
            ...result,
            cmd: updatedCmd,
            l2GasEstimation: {
              estimatedGas: gasUsed.toString(),
              buffer: l2GasBuffer,
              recommendedGasLimit: recommendedGasLimit.toString(),
            },
          };
        }
      } catch (error) {
        if (isAbortError(error)) {
          throw error;
        }
        console.error(
          '❌ L2 gas estimation failed:',
          error instanceof Error ? error.message : String(error)
        );
        console.log('⚠️  Continuing without L2 gas estimation');
      }
    }

    const identity = await resolveTaskCreatorIdentity(creatorEmail, signal);
    const resultWithTaskOrigin = {
      ...resultWithL2Gas,
      taskOriginConfig: {
        taskCreator: {
          commonName: identity,
        },
      },
    };

    const output = JSON.stringify(resultWithTaskOrigin, null, 2);
    throwIfAborted(signal);

    if (outFlag) {
      const outPath = path.resolve(process.cwd(), outFlag);
      const outDir = path.dirname(outPath);
      mkdirSync(outDir, { recursive: true });
      writeFileSync(outPath, output + '\n');
      console.log(`Wrote validation JSON to: ${outPath}`);
    } else {
      console.log(output);
    }
  });

  if (runResult.aborted) {
    console.error(`Aborted by ${runResult.signal}`);
    process.exitCode = runResult.exitCode;
    return;
  }

  // Note: Signing by the task creator should be done separately after all validation files are created
}

main().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
