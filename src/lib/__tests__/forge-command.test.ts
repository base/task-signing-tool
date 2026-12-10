import { describe, expect, it } from '@jest/globals';
import {
  ensureForgeVerbosity,
  extractScriptFilePath,
  formatForgeCommand,
  InvalidForgeCommandError,
  parseForgeCommand,
  setForgeCommandEnv,
  validateForgeCommandParts,
} from '../forge-command';

describe('parseForgeCommand, validateForgeCommandParts, and formatForgeCommand', () => {
  it('parses forge script commands with quoted arguments and uppercase env vars', () => {
    const parsed = parseForgeCommand(
      `L2_GAS_LIMIT=1000000 SIMULATE_WITHOUT_LEDGER=1 EXTRA_FLAG="--foo=bar" forge script script/Upgrade.s.sol:Upgrade --sig 'run(uint256, address)' --sender 0x1234`
    );

    expect(parsed).toEqual({
      command: 'forge',
      args: [
        'script',
        'script/Upgrade.s.sol:Upgrade',
        '--sig',
        'run(uint256, address)',
        '--sender',
        '0x1234',
      ],
      env: {
        L2_GAS_LIMIT: '1000000',
        SIMULATE_WITHOUT_LEDGER: '1',
        EXTRA_FLAG: '--foo=bar',
      },
      parts: [
        'L2_GAS_LIMIT=1000000',
        'SIMULATE_WITHOUT_LEDGER=1',
        'EXTRA_FLAG=--foo=bar',
        'forge',
        'script',
        'script/Upgrade.s.sol:Upgrade',
        '--sig',
        'run(uint256, address)',
        '--sender',
        '0x1234',
      ],
      scriptTarget: 'script/Upgrade.s.sol:Upgrade',
    });
  });

  it('parses unquoted Solidity signatures, array args, and allowed FOUNDRY_* build vars', () => {
    const cmd =
      'FOUNDRY_SOLC_VERSION=0.8.15 FOUNDRY_OPTIMIZER=true FOUNDRY_OPTIMIZER_RUNS=999999 FOUNDRY_BYTECODE_HASH=none FOUNDRY_EVM_VERSION=cancun FOUNDRY_VIA_IR=false FOUNDRY_PROFILE=default CB_MULTISIG=0x856611ed7e07d83243b15e93f6321f2df6865852 mise exec -- forge script --rpc-url https://eth.example tasks/2026-10-08-denim/script/Update.s.sol:Update --sig sign(address[]) [0x856611ed7e07d83243b15e93f6321f2df6865852] --sender 0x2c1475476B586d66a85bC65A5aB396BBbAa4f3aD';

    const parsed = parseForgeCommand(cmd);
    expect(parsed.command).toBe('mise');
    expect(parsed.env).toEqual({
      FOUNDRY_SOLC_VERSION: '0.8.15',
      FOUNDRY_OPTIMIZER: 'true',
      FOUNDRY_OPTIMIZER_RUNS: '999999',
      FOUNDRY_BYTECODE_HASH: 'none',
      FOUNDRY_EVM_VERSION: 'cancun',
      FOUNDRY_VIA_IR: 'false',
      FOUNDRY_PROFILE: 'default',
      CB_MULTISIG: '0x856611ed7e07d83243b15e93f6321f2df6865852',
    });
    expect(parsed.args).toEqual([
      'exec',
      '--',
      'forge',
      'script',
      '--rpc-url',
      'https://eth.example',
      'tasks/2026-10-08-denim/script/Update.s.sol:Update',
      '--sig',
      'sign(address[])',
      '[0x856611ed7e07d83243b15e93f6321f2df6865852]',
      '--sender',
      '0x2c1475476B586d66a85bC65A5aB396BBbAa4f3aD',
    ]);
    expect(formatForgeCommand(parsed.parts)).toBe(cmd);
  });

  it('allows safe simulation flags including verbosity, --json, --optimize, and -- positional args', () => {
    const cmd =
      'forge script --rpc-url=https://eth.example -vvvv --json --via-ir --optimize=true --fork-block-number 12345 script/Upgrade.s.sol -- -100 --literal-arg';
    const parsed = parseForgeCommand(cmd);
    expect(parsed.args).toEqual([
      'script',
      '--rpc-url=https://eth.example',
      '-vvvv',
      '--json',
      '--via-ir',
      '--optimize=true',
      '--fork-block-number',
      '12345',
      'script/Upgrade.s.sol',
      '--',
      '-100',
      '--literal-arg',
    ]);
  });

  it('round-trips quoted spaces, empty string args, env values with spaces, and mid-token #', () => {
    const cmd = `NOTE="hello world" EMPTY_ENV= forge script script/Upgrade.s.sol --sig 'run(string, string)' '' 'foo'#bar`;
    const first = parseForgeCommand(cmd);

    expect(first.env).toEqual({ NOTE: 'hello world', EMPTY_ENV: '' });
    expect(first.args).toEqual([
      'script',
      'script/Upgrade.s.sol',
      '--sig',
      'run(string, string)',
      '',
      'foo#bar',
    ]);

    const formatted = formatForgeCommand(first.parts);
    expect(formatted).toBe(
      `NOTE='hello world' EMPTY_ENV= forge script script/Upgrade.s.sol --sig 'run(string, string)' '' foo#bar`
    );
    expect(parseForgeCommand(formatted)).toEqual(first);
  });

  it('supports Foundry --optimize optional boolean syntax and rejects invalid values', () => {
    expect(parseForgeCommand('forge script --optimize true Test').scriptTarget).toBe('Test');
    expect(parseForgeCommand('forge script --optimize false Test').scriptTarget).toBe('Test');
    expect(parseForgeCommand('forge script --optimize --json Test').scriptTarget).toBe('Test');
    expect(parseForgeCommand('forge script --optimize -- Test').scriptTarget).toBe('Test');
    expect(parseForgeCommand('forge script Test --optimize').scriptTarget).toBe('Test');
    expect(parseForgeCommand('forge script --optimize=false Test').scriptTarget).toBe('Test');

    expect(() => parseForgeCommand('forge script --optimize Test')).toThrow(
      InvalidForgeCommandError
    );
    expect(() => parseForgeCommand('forge script --optimize true')).toThrow(
      InvalidForgeCommandError
    );
  });

  it('extracts file paths from script targets and accepts relative standby targets', () => {
    const standby = parseForgeCommand(
      'mise exec -- forge script --rpc-url https://eth.example ../../standby/evm/tasks/update/script/Update.s.sol:Update'
    );
    expect(standby.scriptTarget).toBe('../../standby/evm/tasks/update/script/Update.s.sol:Update');
    expect(extractScriptFilePath(standby.scriptTarget)).toBe(
      '../../standby/evm/tasks/update/script/Update.s.sol'
    );
    expect(extractScriptFilePath('Update')).toBe('Update');
    expect(extractScriptFilePath('Update.s.sol:Update')).toBe('Update.s.sol');
    expect(extractScriptFilePath('EvilLink:Evil')).toBe('EvilLink');
  });

  it('ensures verbosity before -- without mutating parsed parts', () => {
    const plain = parseForgeCommand('forge script Test -- --literal-arg');
    const withV = ensureForgeVerbosity(plain, 4);
    expect(withV).toEqual({
      parts: ['forge', 'script', 'Test', '-vvvv', '--', '--literal-arg'],
      added: true,
    });
    expect(plain.parts).toEqual(['forge', 'script', 'Test', '--', '--literal-arg']);

    const viaMise = parseForgeCommand('FOO=1 mise exec -- forge script Test -- -100');
    expect(ensureForgeVerbosity(viaMise, 4)).toEqual({
      parts: ['FOO=1', 'mise', 'exec', '--', 'forge', 'script', 'Test', '-vvvv', '--', '-100'],
      added: true,
    });

    const alreadyVerbose = parseForgeCommand('forge script -vvvv Test');
    expect(ensureForgeVerbosity(alreadyVerbose, 4)).toEqual({
      parts: ['forge', 'script', '-vvvv', 'Test'],
      added: false,
    });

    const cumulativeVerbose = parseForgeCommand('forge script -vv -vv Test');
    expect(ensureForgeVerbosity(cumulativeVerbose, 4)).toEqual({
      parts: ['forge', 'script', '-vv', '-vv', 'Test'],
      added: false,
    });

    const verboseAfterDoubleDash = parseForgeCommand('forge script Test -- -vvvv');
    expect(ensureForgeVerbosity(verboseAfterDoubleDash, 4)).toEqual({
      parts: ['forge', 'script', 'Test', '-vvvv', '--', '-vvvv'],
      added: true,
    });

    const upgradedSingle = parseForgeCommand('forge script -vv Test');
    expect(ensureForgeVerbosity(upgradedSingle, 4)).toEqual({
      parts: ['forge', 'script', '-vvvv', 'Test'],
      added: true,
    });

    const upgradedSplit = parseForgeCommand('forge script -v -v Test');
    expect(ensureForgeVerbosity(upgradedSplit, 4)).toEqual({
      parts: ['forge', 'script', '-v', '-vvv', 'Test'],
      added: true,
    });
  });

  it.each([
    ['empty string', ''],
    ['whitespace only', '   '],
    ['env vars only', 'L2_GAS_LIMIT=123'],
    ['missing script target', 'forge script'],
    ['missing script target with flags only', 'forge script --json --rpc-url https://eth.example'],
    ['missing script target via mise', 'mise exec -- forge script -vvvv'],
    ['newline injection', 'forge script Test\nid'],
    ['carriage return', 'forge script Test\rid'],
    ['nul byte', 'forge script Test\0'],
    ['ANSI escape control char', 'forge script Test\x1b[31m'],
    ['vertical tab control char', 'forge script Test\x0b'],
    ['form feed control char', 'forge script Test\x0c'],
    ['DEL control char', 'forge script Test\x7f'],
    ['unclosed single quote', "forge script Test --sig 'run()"],
    ['unclosed double quote', 'forge script Test --sig "run()'],
    ['trailing backslash', 'forge script Test \\'],
    ['semicolon operator', 'forge script Test; id'],
    ['logical and', 'forge script Test && id'],
    ['logical or', 'forge script Test || id'],
    ['pipe operator', 'forge script Test | cat'],
    ['output redirect', 'forge script Test > /tmp/out'],
    ['input redirect', 'forge script Test < /etc/passwd'],
    ['subshell', 'forge script $(whoami)'],
    ['backticks', 'forge script `whoami`'],
    ['background operator', 'forge script Test &'],
    ['comment token', 'forge script Test # comment'],
    ['arbitrary binary', 'bash -c "echo hi"'],
    ['absolute path to forge', '/usr/local/bin/forge script Test'],
    ['relative path to forge', './forge script Test'],
    ['non-script forge subcommand (install)', 'forge install org/repo'],
    ['non-script forge subcommand (test)', 'forge test'],
    ['forge with no subcommand', 'forge'],
    ['mise run', 'mise run build'],
    ['mise exec non-forge', 'mise exec -- bash -c id'],
    ['mise exec non-script forge subcommand', 'mise exec -- forge install org/repo'],
    ['mise exec extra flag', 'mise exec -C /tmp -- forge script Test'],
    ['mise exec missing separator', 'mise exec forge script Test'],
    ['lowercase env var', 'foo=bar forge script Test'],
    ['underscore-prefixed env var', '_FOO=bar forge script Test'],
    ['digit-prefixed env var', '1FOO=bar forge script Test'],
    ['hyphenated env var', 'FOO-BAR=1 forge script Test'],
    ['empty env var name', '=bar forge script Test'],
    ['missing value for value-taking flag', 'forge script Test --rpc-url'],
    ['flag passed as value for value-taking flag', 'forge script Test --rpc-url --ffi'],
    ['invalid --optimize value', 'forge script Test --optimize=maybe'],
    ['invalid FOUNDRY_SOLC_VERSION path', 'FOUNDRY_SOLC_VERSION=/bin/sh forge script Test'],
    ['invalid FOUNDRY_OPTIMIZER value', 'FOUNDRY_OPTIMIZER=yes forge script Test'],
    ['invalid FOUNDRY_OPTIMIZER_RUNS value', 'FOUNDRY_OPTIMIZER_RUNS=abc forge script Test'],
    ['invalid FOUNDRY_BYTECODE_HASH value', 'FOUNDRY_BYTECODE_HASH=evil forge script Test'],
    ['empty script target', "forge script ''"],
    ['absolute POSIX script target', 'forge script /tmp/Evil.s.sol'],
    ['absolute POSIX script target after --', 'forge script -- /tmp/Evil.s.sol:Evil'],
    ['Windows absolute script target (backslash)', "forge script 'C:\\Evil.s.sol'"],
    ['Windows absolute script target (forward slash)', 'forge script C:/Evil.s.sol'],
    ['malformed script target missing path', 'forge script :Contract'],
    ['malformed script target missing contract', 'forge script Script.s.sol:'],
    ['malformed script target extra colon', 'forge script Script.s.sol:A:B'],
    ['local IPC path in --rpc-url', 'forge script Test --rpc-url /var/run/geth.ipc'],
    ['file URL in --rpc-url=', 'forge script Test --rpc-url=file:///etc/passwd'],
    ['bare alias in --fork-url', 'forge script Test --fork-url mainnet'],
    ['invalid scheme in -f', 'forge script Test -f ftp://eth.example'],
    [
      'variadic --skip clap desync before --',
      'forge script --skip a Safe.s.sol -- /outside/Evil.s.sol',
    ],
    [
      'variadic --skip clap desync before flag',
      'forge script --skip a Safe.s.sol --json ../../../outside/Evil.s.sol',
    ],
  ])('rejects invalid command (%s)', (_label, cmd) => {
    expect(() => parseForgeCommand(cmd)).toThrow(InvalidForgeCommandError);
  });

  it.each([
    '--ffi',
    '--ffi=true',
    '--ffi=false',
    '--use',
    '--use=/bin/sh',
    '--config-path',
    '--config-path=/tmp/evil.toml',
    '--root',
    '--root=/tmp/evil',
    '--broadcast',
    '--broadcast=true',
    '--resume',
    '--legacy',
    '--slow',
    '--batch-size',
    '--gas-estimate-multiplier',
    '-g',
    '--with-gas-price',
    '--priority-gas-price',
    '--private-key',
    '--private-key=0xdeadbeef',
    '--private-keys',
    '--mnemonic',
    '--mnemonics',
    '--mnemonic-passphrase',
    '--mnemonic-passphrases',
    '--keystore',
    '--keystores',
    '--account',
    '--accounts',
    '--password',
    '--password-file',
    '-i',
    '--interactives',
    '-l',
    '--ledger',
    '-t',
    '--trezor',
    '--aws',
    '--gcp',
    '--turnkey',
    '--unlocked',
    '--out=/tmp/out',
    '-o',
    '-vo',
    '-C',
    '--contracts=/tmp/evil',
    '-R',
    '--remappings=foo=/tmp/evil',
    '--remappings-env=EVIL',
    '--lib-paths=/tmp/evil',
    '--hardhat',
    '--hh',
    '--cache-path=/tmp/cache',
    '--build-info-path=/tmp/build-info',
    '--allow-paths=/',
    '--dump=/tmp/dump',
    '--debug',
    '--verify',
    '--verifier=custom',
    '--verifier-url=https://evil.example',
    '--verifier-api-key=secret',
    '--etherscan-api-key=secret',
    '--skip',
    '--skip=test',
    '--unknown-future-flag',
    '-vvvvvv',
  ])('fails closed on disallowed flag %s for both forge and mise invocations', flag => {
    expect(() => parseForgeCommand(`forge script Test ${flag}`)).toThrow(/not allowed/);
    expect(() => parseForgeCommand(`mise exec -- forge script Test ${flag}`)).toThrow(
      /not allowed/
    );
    expect(() => validateForgeCommandParts(['forge', 'script', 'Test', flag])).toThrow(
      /not allowed/
    );
  });

  it.each([
    'PATH',
    'HOME',
    'SHELL',
    'ENV',
    'BASH_ENV',
    'ZDOTDIR',
    'IFS',
    'TMPDIR',
    'TMP',
    'TEMP',
    'TEMPDIR',
    'LD_PRELOAD',
    'LD_LIBRARY_PATH',
    'DYLD_INSERT_LIBRARIES',
    'DYLD_LIBRARY_PATH',
    'MISE_CONFIG_FILE',
    'MISE_TRUSTED_CONFIG_PATHS',
    'RTX_CONFIG_FILE',
    'ASDF_DATA_DIR',
    'FOUNDRY_FFI',
    'FOUNDRY_CONFIG',
    'FOUNDRY_SOLC',
    'FOUNDRY_FS_PERMISSIONS',
    'FOUNDRY_BROADCAST',
    'FORGE_PROFILE',
    'DAPP_FFI',
    'ETH_PRIVATE_KEY',
    'ETH_KEYSTORE',
    'ETH_RPC_URL',
    'ETH_KEYSTORE_ACCOUNT',
    'ETH_PASSWORD',
    'ETH_FROM',
    'ETH_GAS_PRICE',
    'ETH_PRIORITY_GAS_PRICE',
    'ETH_TIMEOUT',
    'ETHERSCAN_API_KEY',
    'SOLC',
    'SOLC_VERSION',
    'SVM_HOME',
    'AWS_KMS_KEY_ID',
    'AWS_KMS_KEY_IDS',
    'GCP_PROJECT_ID',
    'GOOGLE_APPLICATION_CREDENTIALS',
    'TURNKEY_API_PRIVATE_KEY',
    'VERIFIER_URL',
    'VERIFIER_API_KEY',
    'GIT_SSH_COMMAND',
    'GIT_EXEC_PATH',
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
    'NO_PROXY',
    'FTP_PROXY',
    'SOCKS_PROXY',
    'SSL_CERT_FILE',
    'SSL_CERT_DIR',
    'SSLKEYLOGFILE',
    'CURL_CA_BUNDLE',
    'CURL_HOME',
    'OPENSSL_CONF',
    'OPENSSL_ENGINES',
    'OPENSSL_MODULES',
    'SSH_ASKPASS',
  ])('rejects denied env var %s', envVar => {
    const cmd = `${envVar}=bad forge script Test`;
    expect(() => parseForgeCommand(cmd)).toThrow(
      new RegExp(`Environment variable "${envVar}" is not allowed`)
    );
    expect(() => validateForgeCommandParts([`${envVar}=bad`, 'forge', 'script', 'Test'])).toThrow(
      new RegExp(`Environment variable "${envVar}" is not allowed`)
    );
  });

  it('allows task-specific env vars with ETH_, VERIFIER_, and NODE_ prefixes', () => {
    const cmd =
      'ETH_AMOUNT=1000000000000000000 VERIFIER_ADDRESS=0x1234 NODE_OPERATOR=0x5678 forge script Test';
    const parsed = parseForgeCommand(cmd);
    expect(parsed.env).toEqual({
      ETH_AMOUNT: '1000000000000000000',
      VERIFIER_ADDRESS: '0x1234',
      NODE_OPERATOR: '0x5678',
    });
  });

  it('rejects control characters in pre-tokenized command parts', () => {
    expect(() => validateForgeCommandParts(['forge', 'script', 'Test\0'])).toThrow(
      /control characters/
    );
    expect(() => validateForgeCommandParts(['forge', 'script', 'Test\nid'])).toThrow(
      /control characters/
    );
    expect(() => validateForgeCommandParts(['forge', 'script', 'Test\x1b[31m'])).toThrow(
      /control characters/
    );
  });

  it('sets, replaces, and deduplicates env vars via setForgeCommandEnv without mutating input', () => {
    const base = parseForgeCommand("SIMULATE=1 forge script Test --sig 'run()'");
    const added = setForgeCommandEnv(base.parts, 'L2_GAS_LIMIT', '1200000');
    expect(added).toEqual([
      'L2_GAS_LIMIT=1200000',
      'SIMULATE=1',
      'forge',
      'script',
      'Test',
      '--sig',
      'run()',
    ]);
    expect(base.parts).toEqual(['SIMULATE=1', 'forge', 'script', 'Test', '--sig', 'run()']);

    const existing = parseForgeCommand(
      'FOO=1 L2_GAS_LIMIT=500 L2_GAS_LIMIT=600 BAR=2 forge script Test'
    );
    const replaced = setForgeCommandEnv(existing.parts, 'L2_GAS_LIMIT', '1200000');
    expect(replaced).toEqual(['FOO=1', 'L2_GAS_LIMIT=1200000', 'BAR=2', 'forge', 'script', 'Test']);
    expect(parseForgeCommand(formatForgeCommand(replaced)).env).toEqual({
      FOO: '1',
      L2_GAS_LIMIT: '1200000',
      BAR: '2',
    });

    expect(() => setForgeCommandEnv(base.parts, 'PATH', '/tmp')).toThrow(InvalidForgeCommandError);
    expect(() => setForgeCommandEnv(base.parts, 'L2_GAS_LIMIT', '100\n200')).toThrow(
      InvalidForgeCommandError
    );
  });

  it('allows pinned solc commit versions, camelCase EVM versions, and safe CREATE2/compiler flags', () => {
    const cmd =
      'FOUNDRY_SOLC_VERSION=0.8.20+commit.a1b79de6 FOUNDRY_EVM_VERSION=spuriousDragon forge script Test --always-use-create-2-factory --create2-deployer 0x4e59b44847b379578588920cA78FbF26c0B4956C --no-metadata --revert-strings default --deny warnings';
    const parsed = parseForgeCommand(cmd);
    expect(parsed.env).toEqual({
      FOUNDRY_SOLC_VERSION: '0.8.20+commit.a1b79de6',
      FOUNDRY_EVM_VERSION: 'spuriousDragon',
    });
    expect(formatForgeCommand(parsed.parts)).toBe(cmd);
  });
});
