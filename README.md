# Base Task Signing Tool

## Quick Start

1. Install dependencies

```bash
npm ci
```

2. Build and start the server (bound to `127.0.0.1` with strict CSP)

```bash
npm run build && npm run start
```

For local development with hot reload, run `npm run dev`.

3. Open [http://127.0.0.1:3000](http://127.0.0.1:3000) in your browser.

## Task Repository Integration

To use this tool in a task repository like [contract-deployments](https://github.com/base/contract-deployments), clone this repo into the root of the task repo.

```bash
git clone https://github.com/base/task-signing-tool.git
```

### Expected Directory Layout

Place this repository at the root of your task repository. Active tasks live under `active/evm/tasks/<YYYY-MM-DD-slug>/` and reusable standby invocations live under `standby/evm/tasks/<operation>/`, each holding per-network `config/<network>/` (validation configs and signer README) and `signatures/<network>/` directories, while sharing the `active/evm` Foundry project.

```12:40:root-of-your-task-repo
contract-deployments/             # your task repo root (example)
├─ task-signing-tool/             # this repo cloned here
│  ├─ src/
│  └─ ...
└─ active/
   └─ evm/
      └─ tasks/
         ├─ 2025-06-04-upgrade-foo/           # task directory (YYYY-MM-DD-task-name)
         │  ├─ config/
         │  │  ├─ mainnet/                     # per-network config + Foundry project
         │  │  │  ├─ README.md                 # optional, used for status parsing
         │  │  │  ├─ validations/
         │  │  │  │  ├─ base-sc.json           # config for "Base SC" user type
         │  │  │  │  ├─ coinbase.json          # config for "Coinbase" user type
         │  │  │  │  └─ op.json                # config for "OP" user type
         │  │  │  ├─ script/                   # Foundry scripts
         │  │  │  └─ lib/                      # Foundry dependencies
         │  │  └─ sepolia/
         │  │     └─ ...
         │  └─ signatures/                     # signatures (separate from config, per-network)
         │     ├─ mainnet/
         │     │  ├─ creator-signature.json
         │     │  ├─ base-facilitator-signature.json
         │     │  └─ base-sc-facilitator-signature.json
         │     └─ sepolia/
         │        └─ ...
         └─ 2025-07-12-upgrade-bar/
            └─ ...
```

Key requirements and notes:

- **Networks**: Supported networks are listed in `src/lib/constants.ts` and currently include `mainnet`, `sepolia`, and `zeronet`.
- **Task folder naming**: Active task directories must match `YYYY-MM-DD-<slug>` (e.g. `2025-06-04-upgrade-foo`). Standby operations under `standby/evm/tasks/` use dateless lowercase kebab-case names (e.g. `delay-upgrade-activation`) and are listed only when `config/<network>/validations/` contains at least one regular `.json` validation profile.
- **Validation configs**: For each task, place config files under `validations/` named by user type in kebab-case plus `.json`:
  - "Base SC" → `base-sc.json`
  - "Coinbase" → `coinbase.json`
  - "OP" → `op.json`
- **Task origin signatures**: By default, tasks require three signature files stored per-network in `tasks/<task-name>/signatures/<network>/`: `creator-signature.json`, `base-facilitator-signature.json`, and `base-sc-facilitator-signature.json`. Signatures are stored separately from the config directory (which is what the tarball is signed over) so signing does not change the signed content. Use the `genTaskOriginSig.ts` script to generate these. On testnets (`sepolia`, `zeronet`), set `skipTaskOriginValidation: true` in the validation config to opt out; mainnet tasks always require task origin signatures.
- **Script execution**: The tool executes Foundry from `active/evm`. Ensure your Foundry project or script context is available under the per-network config directory (`tasks/<task-name>/config/<network>/`); the tool will run the `cmd` specified in your validation config. Temporary outputs like `temp-script-output.txt` will be written there.
- **Optional README parsing**: If `tasks/<task-name>/config/<network>/README.md` exists, the tool may parse it to display status.

### Task README structure

When present, each task's `README.md` is parsed to populate the UI. Place it at `active/evm/tasks/<YYYY-MM-DD-slug>/config/<network>/README.md` (or `standby/evm/tasks/<operation>/config/<network>/README.md` for standby invocations, which never fall back to the canonical operation README) and follow these rules:

- **Status line (required for status display)**: Include a line containing `Status:` within the first 20 lines. Recognized values are `PENDING`, `READY TO SIGN`, and `EXECUTED` (case-insensitive). If `EXECUTED` is not present and `READY TO SIGN` is not present, the status is treated as `PENDING`.

- **Description (optional but recommended)**: Add a `## Description` section. The first paragraph after this header is shown in the UI and should be concise (aim for ≤150 chars). Formatting like bold, italics, and inline code is stripped.

- **Title (optional)**: You may start with a `#` title. It is ignored for parsing the description fallback, but is fine for readability.

- **Task name display**: The UI derives the display name from the folder slug after the date (e.g., `2025-06-04-upgrade-system-config` → `Upgrade System Config`). Choose meaningful slugs.

Examples

Minimal pending task:

```markdown
# Upgrade System Config

Status: PENDING

## Description

Upgrade System Config to enable feature flags for new modules.
```

Ready to sign:

```markdown
# Upgrade System Config

Status: READY TO SIGN

## Description

Multisig proposal prepared; awaiting signatures from designated signers.
```

### Validation file structure

Validation configs live under each task directory at `active/evm/tasks/<YYYY-MM-DD-slug>/config/<network>/validations/` or `standby/evm/tasks/<operation>/config/<network>/validations/` and are selected by user type:

- `base-sc.json` for **Base SC**
- `coinbase.json` for **Coinbase**
- `op.json` for **OP**

These files must be valid JSON and conform to the schema enforced by the app. Required fields and constraints:

- **cmd** (string): The full forge command to execute (e.g., `forge script script/Test.s.sol --sig 'run()' --sender 0xabc...`).
- **ledgerId** (number): Non‑negative integer hardware wallet account index (`m/44'/60'/<ledgerId>'/0/0`), used for both Ledger and Trezor.
- **rpcUrl** (string): HTTPS RPC endpoint to use for simulation.
- **expectedDomainAndMessageHashes** (object):
  - **address** (0x40 hex string)
  - **domainHash** (0x64 hex string)
  - **messageHash** (0x64 hex string)
- **stateOverrides** (array): Each entry:
  - **name** (string)
  - **address** (0x40 hex string)
  - **overrides** (array of objects): each with **key** (0x64), **value** (0x64), **description** (string)
- **stateChanges** (array): Each entry:
  - **name** (string)
  - **address** (0x40 hex string)
  - **changes** (array of objects): each with **key** (0x64), **before** (0x64), **after** (0x64), **description** (string)
- **balanceChanges** (array, optional): Each entry:
  - **name** (string)
  - **address** (0x40 hex string)
  - **field** (string)
  - **before** (0x64 hex string)
  - **after** (0x64 hex string)
  - **description** (string)
  - **allowDifference** (boolean)
- **skipTaskOriginValidation** (boolean, optional, testnet only): Set to `true` to opt out of task origin signature validation on testnets (`sepolia`, `zeronet`). Rejected on `mainnet`, where task origin validation is mandatory. If omitted or `false`, task origin validation is enabled and signatures are required.
- **taskOriginConfig** (object, optional but required if task origin validation is enabled):
  - **taskCreator** (object):
    - **commonName** (string): The email address of the task signer/creator (extracted from their certificate's Subject Alternative Name).

Notes:

- Sorting is not required; the tool sorts by address and storage slot for comparison.
- The tool reads `rpcUrl` and `ledgerId` directly from this file.
- When task origin validation is enabled, three signature files must exist in `tasks/<task-name>/signatures/<network>/` (see **Task Origin Signing** below).

Minimal example (`validations/base-sc.json`):

```json
{
  "cmd": "forge script script/Upgrade.s.sol --sig 'run()' --sender 0x1234567890123456789012345678901234567890",
  "ledgerId": 0,
  "rpcUrl": "https://mainnet.example.com",
  "expectedDomainAndMessageHashes": {
    "address": "0x9C4a57Feb77e294Fd7BF5EBE9AB01CAA0a90A110",
    "domainHash": "0x88aac3dc27cc1618ec43a87b3df21482acd24d172027ba3fbb5a5e625d895a0b",
    "messageHash": "0x9ef8cce91c002602265fd0d330b1295dc002966e87cd9dc90e2a76efef2517dc"
  },
  "stateOverrides": [
    {
      "name": "Base Multisig",
      "address": "0x9855054731540A48b28990B63DcF4f33d8AE46A1",
      "overrides": [
        {
          "key": "0x0000000000000000000000000000000000000000000000000000000000000004",
          "value": "0x0000000000000000000000000000000000000000000000000000000000000001",
          "description": "Lower threshold for simulation"
        }
      ]
    }
  ],
  "stateChanges": [
    {
      "name": "System Config",
      "address": "0x73a79Fab69143498Ed3712e519A88a918e1f4072",
      "changes": [
        {
          "key": "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc",
          "before": "0x000000000000000000000000340f923e5c7cbb2171146f64169ec9d5a9ffe647",
          "after": "0x00000000000000000000000078ffe9209dff6fe1c9b6f3efdf996bee60346d0e",
          "description": "Update implementation address"
        }
      ]
    }
  ],
  "taskOriginConfig": {
    "taskCreator": {
      "commonName": "alice@example.com"
    }
  }
}
```

### Hardware wallets

The signing step supports Ledger and Trezor (Model T, Safe 3, Safe 5).

- **Ledger** blind-signs the validated domain and message hashes via [`eip712sign`](https://github.com/base/eip712sign) (`eip712sign --ledger`).
- **Trezor** signs the full EIP-712 `SafeTx` via `eip712sign --trezor` (v0.0.16+, through [base/usbwallet](https://github.com/base/usbwallet)). The device shows each SafeTx field, then asks the signer to confirm the message hash. The tool builds the typed data from the task simulation and refuses to sign unless it hashes to the exact domain and message hashes that were validated. It checks that eip712sign signed those hashes and that the signature recovers to the device address.

Trezor setup:

- eip712sign v0.0.16 or newer (`make deps` in contract-deployments installs it, or `go install github.com/base/eip712sign@v0.0.16`). v0.0.15 added `--trezor` but sends the domain `chainId` to the device as 0, so its Trezor signatures do not recover.
- Firmware 2.9.1 or newer. eip712sign refuses older Core firmware, because message hash display arrived in 2.9.1.
- Close Trezor Suite before signing, because it holds the USB device.
- Turn passphrase protection off for the signing wallet. eip712sign answers passphrase requests with an empty passphrase, so it signs with the standard wallet.

The tool signs with `m/44'/60'/{account}'/0/0`; use account 0 unless your signer address is elsewhere. To print the address:

```bash
eip712sign --trezor --address --hd-paths "m/44'/60'/0'/0/0"
```

On the device:

- The domain name and version show as "unknown". This is expected: Safe's EIP-712 domain has only `chainId` and `verifyingContract`.
- Tap "Show full message" to review every SafeTx field. Skipping it jumps to the end, and there is no back button.
- Check that the message hash on the device matches the Message Hash in the tool before confirming. The domain hash is not shown; the domain is checked through the chain ID and Safe address fields.

Trezor signing needs the task simulation to emit the SafeTx. Besides `dataToSign`, the `stateDiff.json` written by the Foundry script must contain:

- **safeTx** (hex string): `abi.encode(SafeTx)` for `targetSafe`, where `SafeTx` is the struct `(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 nonce)`.

The chain ID comes from `rpcUrl` and the verifying contract is `targetSafe`. Domains for Safe >= 1.3.0 (with `chainId`) and for older Safes are both supported. If `safeTx` is missing, the Trezor option is disabled and Ledger signing still works. If `safeTx` is present but does not hash to `dataToSign`, validation fails.

### Generate a validation file from a Foundry run

Use `scripts/genValidationFile.ts` to transform a Foundry run (which emits a `stateDiff.json` file in your task directory) into the validation JSON the app consumes.

Requirements:

- **Foundry** installed (`forge` on PATH)
- **RPC URL** for the target L1 network
- Your Foundry script must write `stateDiff.json` into the provided `--workdir`

Flags:

- `--rpc-url, -r`: HTTPS RPC URL. Used to resolve `chainId` for decoding
- `--workdir, -w`: Directory where `stateDiff.json` is produced and where the forge command will run
- `--forge-cmd, -f`: Full forge command to execute (quoted as a single string)
- `--ledger-id, -l` (optional): Ledger account index to use in the validation JSON (defaults to 0)
- `--out, -o` (optional): Output file for the resulting JSON (defaults to stdout)
- `--creator-email <email>` (optional): Task creator email for `taskOriginConfig.taskCreator.commonName` (must match the certificate SAN casing; skips local `~/.ottr/device-certificate.pem` lookup and `ottr-cli` minting)
- `--estimate-l2-gas` (optional): Enable L2 gas estimation (only use for depositTransaction calls)
- `--l2-rpc-url <url>` (optional): L2 RPC URL for gas estimation (required when using `--estimate-l2-gas`)
- `--l2-gas-buffer <percent>` (optional): Buffer percentage to add to estimated L2 gas (defaults to 20, range: 0-100)
- `--help, -h`: Show help

General usage (tsx):

```bash
# From the task-signing-tool repo root
npm ci
npx tsx scripts/genValidationFile.ts \
  --rpc-url https://mainnet.example \
  --workdir active/evm \
  --forge-cmd "forge script <path>:<Contract> --sig 'run()' --sender 0xabc..." \
  --out active/evm/tasks/<YYYY-MM-DD-task>/config/<network>/validations/<user-type>.json
```

Alternative (bun):

```bash
# From the task-signing-tool repo root
npm ci
bun run scripts/genValidationFile.ts \
  --rpc-url https://mainnet.example \
  --workdir active/evm \
  --forge-cmd "forge script <path>:<Contract> --sig 'run()' --sender 0xabc..." \
  --out active/evm/tasks/<YYYY-MM-DD-task>/config/<network>/validations/<user-type>.json
```

Example from a Makefile (variables expanded in your environment):

```bash
cd "$SIGNER_TOOL_PATH" && \
  npm ci && \
  bun run scripts/genValidationFile.ts --rpc-url "$L1_RPC_URL" \
    --workdir ../active/evm \
    --forge-cmd 'forge script --rpc-url "$L1_RPC_URL" SwapOwner --sig "sign()" --sender "$SENDER"' \
    --out ../active/evm/tasks/<YYYY-MM-DD-task>/config/<network>/validations/test.json
```

Notes:

- Quote the entire `--forge-cmd` so that inner quotes for `--sig` are preserved by your shell. On macOS/Linux, prefer single quotes around the whole command and double quotes inside for signatures/addresses.
- `--workdir` points to the forge script root, `active/evm`. If you keep this repo inside the task repo root, `../active/evm` refers to it when running from `task-signing-tool/`.
- If `--out` is omitted, the JSON is printed to stdout.

### Task Origin Signing

Use `scripts/genTaskOriginSig.ts` to sign task folders for origin validation. Task origin validation ensures that tasks are signed by authorized parties before execution.

#### Signature files

When task origin validation is enabled, three signature files must exist in `tasks/<task-name>/signatures/<network>/`:

- **Task Creator**: `creator-signature.json` — common name is the email of the task author (e.g., `alice@example.com`)
- **Base Facilitator**: `base-facilitator-signature.json` — common name is `base-facilitators` (group)
- **Security Council Facilitator**: `base-sc-facilitator-signature.json` — common name is `base-sc-facilitators` (group)

The **common name** is extracted from the signer's X.509 certificate Subject Alternative Name (SAN). For task creators, this is their email address. For facilitators, it is the group name they belong to.

Signatures are stored under a per-network `signatures/<network>/` directory, separate from the `config/<network>/` directory that the tarball is signed over, to ensure the signed content remains unchanged after signing.

#### Requirements

- `ottr-cli` installed and available on PATH for signing

#### Commands

The script supports four commands:

- `sign`: Generate a signature for a task
- `verify`: Verify a single signature
- `verify-all`: Verify all three signatures (creator + both facilitators)
- `tar`: Create a deterministic tarball from a task folder (for debugging and testing)

#### Flags

- `--task-folder, -t`: **Required.** Path to the task folder to sign/verify
- `--signature-path, -p`: Directory to store/read signatures (defaults to task folder)
- `--facilitator, -f`: Facilitator type: `base` or `security-council`. Omit to sign/verify as task creator
- `--common-name, -c`: Common name for verification (required for task creator verification)
- `--help, -h`: Show help message

Run `--help` for the full usage guide:

```bash
npm ci
npx tsx scripts/genTaskOriginSig.ts --help
```

#### Usage examples

**Sign as task creator:**

```bash
npm ci
npx tsx scripts/genTaskOriginSig.ts sign \
  --task-folder <path>/tasks/<task>/config/<network> \
  --signature-path <path>/tasks/<task>/signatures/<network>
```

**Sign as Base facilitator:**

```bash
npm ci
npx tsx scripts/genTaskOriginSig.ts sign \
  --task-folder <path>/tasks/<task>/config/<network> \
  --signature-path <path>/tasks/<task>/signatures/<network> \
  --facilitator base
```

**Verify task creator signature:**

```bash
npm ci
npx tsx scripts/genTaskOriginSig.ts verify \
  --task-folder <path>/tasks/<task>/config/<network> \
  --signature-path <path>/tasks/<task>/signatures/<network> \
  --common-name alice@example.com
```

#### Opting out of task origin validation

To disable task origin validation for a testnet task (`sepolia` or `zeronet`), set `skipTaskOriginValidation: true` in the validation config file. This setting is rejected on `mainnet`, where task origin signatures are always required:

```json
{
  "cmd": "forge script script/Upgrade.s.sol --sig 'run()' --sender 0xabc...",
  "ledgerId": 0,
  "rpcUrl": "https://sepolia.example.com",
  "skipTaskOriginValidation": true,
  "expectedDomainAndMessageHashes": { ... },
  "stateOverrides": [ ... ],
  "stateChanges": [ ... ]
}
```

### L2 Gas Estimation for Deposit Transactions

For tasks that involve deposit transactions to L2, you can optionally estimate the L2 gas required by enabling the `--estimate-l2-gas` flag.

#### How It Works

When you enable `--estimate-l2-gas`:

1. The tool parses the forge simulation output for the `TransactionDeposited` event
2. Extracts L2 transaction details from the event's `opaqueData` field (target, value, gasLimit, data)
3. Uses viem's `estimateGas` to estimate L2 gas via RPC call
4. Adds a configurable buffer (default 20%)
5. The estimated gas is included in the validation JSON

**Important:**

- Only use this flag when your transaction emits a `TransactionDeposited` event (typically from calling `depositTransaction` on OptimismPortal)
- The tool automatically adds `-vvvv` to the forge command to capture event output

#### Usage Example

```bash
npx tsx scripts/genValidationFile.ts \
  --rpc-url https://mainnet.example \
  --workdir active/evm \
  --forge-cmd "forge script script/MyDeposit.s.sol:MyDeposit --sig 'run()' --sender 0xabc --json" \
  --estimate-l2-gas \
  --l2-rpc-url https://base-mainnet.example \
  --l2-gas-buffer 25 \
  --out active/evm/tasks/2025-06-04-my-l2-deposit/config/<network>/validations/base-sc.json
```

#### Validation File Output

When L2 gas estimation is enabled, the validation file will include:

```json
{
  "taskName": "...",
  "...": "...",
  "l2GasEstimation": {
    "estimatedGas": "123456",
    "buffer": 25,
    "recommendedGasLimit": "154320"
  }
}
```

The `recommendedGasLimit` is calculated as: `estimatedGas * (100 + buffer) / 100`
