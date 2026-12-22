import { archiveBot } from '../bots.js';
import { CLI_BIN, getErrorMessage } from '../constants.js';
import { assertCliNotOlder } from '../manifest.js';
import { readGitignoreBlock } from '../templates.js';
import type { CliContext } from '../types.js';
import { Workspace } from '../workspace.js';

/**
 * CLI adapter for `silibot archive <bot-id>`.
 */
export async function runArchive({
  args = [],
  flags = {},
  cwd = process.cwd(),
  stdout = process.stdout,
  stderr = process.stderr,
}: CliContext = {}): Promise<number> {
  const usage = `Usage: ${CLI_BIN} archive <bot-id>\n`;
  if (flags.help) {
    stdout.write(usage);
    return 0;
  }

  const botId = args[0]?.trim();
  if (!botId || args.length > 1) {
    stderr.write(`Error: Expected exactly one <bot-id>.\n${usage}`);
    return 1;
  }

  try {
    const workspace = Workspace.open(cwd);
    const { archiveDirRel, gitignoreStatus } = await workspace.withLock(() => {
      workspace.assertNoPendingUpdate();
      const manifest = workspace.readManifest();
      assertCliNotOlder(manifest);
      // Rules from an older version may not cover every credential file the archive will hold.
      const gitignoreStatus = workspace.syncGitignore(readGitignoreBlock());
      return { ...archiveBot(workspace, manifest, botId), gitignoreStatus };
    });

    if (archiveDirRel === null) {
      stdout.write(`Unregistered bot '${botId}'; its directory was already gone.\n`);
    } else {
      stdout.write(`Archived bot '${botId}' to ${archiveDirRel}/\n`);
      stdout.write('  Nothing was deleted; this includes any .env file or secrets/ directory.\n');
    }
    if (gitignoreStatus !== 'skipped') {
      stdout.write('  Refreshed the managed block in .gitignore.\n');
    }
    stdout.write('\nStill to check by hand:\n');
    stdout.write(`  1. Schedules or automations in your host that start '${botId}'\n`);
    stdout.write('  2. Accounts, API keys, and webhooks that only this bot used\n');
    stdout.write(`  3. Mentions of '${botId}' in BOT.md, MEMORY.md, and shared/\n`);
    return 0;
  } catch (err: unknown) {
    stderr.write(`Error: ${getErrorMessage(err)}\n`);
    return 1;
  }
}
