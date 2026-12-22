import {
  CLI_BIN,
  DEFAULT_WORKSPACE_DIR,
  KIT_NAME,
  getErrorMessage,
  getKitVersion,
} from './constants.js';
import type {
  CliCommandHandler,
  CliContext,
  CliFlags,
  ParsedCliArgs,
} from './types.js';

interface CommandSpec {
  load: () => Promise<CliCommandHandler>;
  flags: readonly string[];
  maxArgs: number;
}

const COMMANDS: ReadonlyMap<string, CommandSpec> = new Map<string, CommandSpec>([
  [
    'init',
    {
      load: () => import('./commands/init.js').then((m) => m.runInit),
      flags: ['bot', 'clone', 'description', 'no-git'],
      maxArgs: 1,
    },
  ],
  [
    'update',
    {
      load: () => import('./commands/update.js').then((m) => m.runUpdate),
      // `force` is accepted here only so that `runUpdate` can explain why it is unsupported.
      flags: ['check', 'dry-run', 'accept', 'keep', 'restore-missing', 'recover', 'force'],
      maxArgs: 0,
    },
  ],
  [
    'doctor',
    {
      load: () => import('./commands/doctor.js').then((m) => m.runDoctor),
      flags: ['fix', 'json'],
      maxArgs: 0,
    },
  ],
  [
    'archive',
    {
      load: () => import('./commands/archive.js').then((m) => m.runArchive),
      flags: [],
      maxArgs: 1,
    },
  ],
]);

export const BOOLEAN_FLAGS: ReadonlySet<string> = new Set([
  'check',
  'dry-run',
  'fix',
  'json',
  'no-git',
  'restore-missing',
  'recover',
  'help',
  'version',
  'force',
]);

export const VALUE_FLAGS: ReadonlySet<string> = new Set([
  'bot',
  'clone',
  'description',
  'accept',
  'keep',
]);

export const REPEATABLE_FLAGS: ReadonlySet<string> = new Set([
  'accept',
  'keep',
]);

function assignBooleanFlag(flags: CliFlags, name: string): boolean {
  switch (name) {
    case 'check':
      flags.check = true;
      return true;
    case 'dry-run':
      flags['dry-run'] = true;
      return true;
    case 'fix':
      flags.fix = true;
      return true;
    case 'json':
      flags.json = true;
      return true;
    case 'no-git':
      flags['no-git'] = true;
      return true;
    case 'restore-missing':
      flags['restore-missing'] = true;
      return true;
    case 'recover':
      flags.recover = true;
      return true;
    case 'help':
      flags.help = true;
      return true;
    case 'version':
      flags.version = true;
      return true;
    case 'force':
      flags.force = true;
      return true;
    default:
      return false;
  }
}

function pushRepeatableFlag(current: string | string[] | undefined, val: string): string[] {
  if (Array.isArray(current)) {
    return [...current, val];
  }
  if (typeof current === 'string') {
    return [current, val];
  }
  return [val];
}

function assignValueFlag(flags: CliFlags, name: string, val: string): void {
  switch (name) {
    case 'accept':
      flags.accept = pushRepeatableFlag(flags.accept, val);
      break;
    case 'keep':
      flags.keep = pushRepeatableFlag(flags.keep, val);
      break;
    case 'bot':
      flags.bot = val;
      break;
    case 'clone':
      flags.clone = val;
      break;
    case 'description':
      flags.description = val;
      break;
  }
}

/**
 * Parse CLI `argv` tokens into `{ command, args, flags, unknownFlags }`.
 */
export function parseArgs(argv: readonly string[]): ParsedCliArgs {
  let command: string | null = null;
  const args: string[] = [];
  const flags: CliFlags = {};
  const unknownFlags: string[] = [];
  let endOfOptions = false;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === undefined) continue;

    if (endOfOptions) {
      if (command === null) {
        command = token;
      } else {
        args.push(token);
      }
      continue;
    }

    if (token === '--') {
      endOfOptions = true;
      continue;
    }

    if (token === '-h') {
      flags.help = true;
      continue;
    }

    if (token === '-v') {
      flags.version = true;
      continue;
    }

    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      const name = eqIdx === -1 ? token.slice(2) : token.slice(2, eqIdx);
      const inlineVal = eqIdx === -1 ? undefined : token.slice(eqIdx + 1);

      if (BOOLEAN_FLAGS.has(name)) {
        if (inlineVal !== undefined) {
          throw new Error(`Flag --${name} does not take a value.`);
        }
        assignBooleanFlag(flags, name);
        continue;
      }

      if (VALUE_FLAGS.has(name)) {
        let val: string;
        if (inlineVal !== undefined) {
          val = inlineVal;
        } else {
          const nextToken = argv[i + 1];
          if (nextToken === undefined || nextToken.startsWith('--')) {
            throw new Error(`Missing value for --${name}.`);
          }
          val = nextToken;
          i++;
        }
        assignValueFlag(flags, name, val);
        continue;
      }

      unknownFlags.push(token);
      continue;
    }

    if (token.startsWith('-') && token.length > 1) {
      unknownFlags.push(token);
      continue;
    }

    if (command === null) {
      command = token;
    } else {
      args.push(token);
    }
  }

  return { command, args, flags, unknownFlags };
}

function formatHelp(): string {
  return [
    `${KIT_NAME} v${getKitVersion()} — local multi-bot workspace lifecycle CLI`,
    '',
    'Usage:',
    `  ${CLI_BIN} init [targetDir] [--no-git]  (default: ./${DEFAULT_WORKSPACE_DIR})`,
    `  ${CLI_BIN} init --bot <bot-id> [--clone <source-bot-id>] [--description "<text>"]`,
    `  ${CLI_BIN} update [--check | --dry-run] [--accept <relPath>] [--keep <relPath>] [--restore-missing] [--recover]`,
    `  ${CLI_BIN} doctor [--fix] [--json]`,
    `  ${CLI_BIN} archive <bot-id>`,
    '',
    'Global options:',
    '  -h, --help      Show this help message',
    '  -v, --version   Show CLI version',
    '',
  ].join('\n');
}

/**
 * Route parsed CLI arguments to the target command handler and return its exit code.
 */
export async function runCli(
  argv: readonly string[],
  { cwd = process.cwd(), stdout = process.stdout, stderr = process.stderr }: CliContext = {},
): Promise<number> {
  let parsed: ParsedCliArgs;
  try {
    parsed = parseArgs(argv);
  } catch (err: unknown) {
    stderr.write(`Error: ${getErrorMessage(err)}\n`);
    return 1;
  }

  const { command, args, flags, unknownFlags } = parsed;

  if (unknownFlags.length > 0) {
    stderr.write(
      `Error: Unknown option(s): ${unknownFlags.join(', ')}\nRun "${CLI_BIN} --help" for usage.\n`,
    );
    return 1;
  }

  if (flags.version) {
    stdout.write(`${KIT_NAME} ${getKitVersion()}\n`);
    return 0;
  }

  if (!command || command === 'help' || (flags.help && !COMMANDS.has(command))) {
    stdout.write(formatHelp());
    return 0;
  }

  if (flags.force && command !== 'update') {
    stderr.write('Error: --force is not supported.\n');
    return 1;
  }

  const spec = COMMANDS.get(command);
  if (!spec) {
    stderr.write(
      `Error: Unknown command "${command}".\nRun "${CLI_BIN} --help" for usage.\n`,
    );
    return 1;
  }

  if (!flags.help) {
    const misplaced = Object.keys(flags).filter((name) => !spec.flags.includes(name));
    if (misplaced.length > 0) {
      stderr.write(
        `Error: '${CLI_BIN} ${command}' does not support ${misplaced.map((name) => `--${name}`).join(', ')}.\nRun "${CLI_BIN} ${command} --help" for usage.\n`,
      );
      return 1;
    }
    if (args.length > spec.maxArgs) {
      stderr.write(
        `Error: Unexpected argument(s) for '${CLI_BIN} ${command}': ${args.slice(spec.maxArgs).join(' ')}\nRun "${CLI_BIN} ${command} --help" for usage.\n`,
      );
      return 1;
    }
  }

  try {
    const runCommand = await spec.load();
    const code = await runCommand({ args, flags, cwd, stdout, stderr });
    return typeof code === 'number' ? code : 0;
  } catch (err: unknown) {
    stderr.write(`Error: ${getErrorMessage(err)}\n`);
    return 1;
  }
}
