import fs from 'node:fs';
import path from 'node:path';
import { addBot, validateBotId } from '../bots.js';
import {
  CLI_BIN,
  DEFAULT_WORKSPACE_DIR,
  MANIFEST_FILE,
  REQUIRED_WORKSPACE_DIRS,
  TEMPLATES_DIR,
  TIER1_MANAGED_FILES,
  TIER2_SCAFFOLD_FILES,
  getErrorCode,
  getErrorMessage,
  getKitVersion,
} from '../constants.js';
import { createGitAdapter } from '../git.js';
import { assertCliNotOlder, createEmptyManifest } from '../manifest.js';
import { readGitignoreBlock, readManagedTemplate } from '../templates.js';
import type { BotSource, CliContext, CliFlags, GitInitResult, WritableStreamLike } from '../types.js';
import { Workspace, assertSafeInsideRoot, existsPath } from '../workspace.js';

type InitGitStatus = GitInitResult['status'] | 'skipped';

interface InitSummaryData {
  stdout: WritableStreamLike;
  stderr: WritableStreamLike;
  workspace: Workspace;
  cwd: string;
  noGit: boolean;
  gitStatus: InitGitStatus;
  created: string[];
  updated: string[];
  skipped: string[];
  existingUserWarnings: string[];
  warnings: string[];
}

function printInitUsage(stream: WritableStreamLike): void {
  stream.write(
    [
      'Usage:',
      `  ${CLI_BIN} init [targetDir] [--no-git]  (default: ./${DEFAULT_WORKSPACE_DIR})`,
      `  ${CLI_BIN} init --bot <bot-id> [--clone <source-bot-id>] [--description "..."]`,
      '',
    ].join('\n'),
  );
}

function resolveRealCwd(cwd: string): string {
  const resolved = path.resolve(cwd);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function renderInitSummary({
  stdout,
  stderr,
  workspace,
  cwd,
  noGit,
  gitStatus,
  created,
  updated,
  skipped,
  existingUserWarnings,
  warnings,
}: InitSummaryData): void {
  stdout.write(`Initialized sili-bot workspace at ${workspace.rootDir}\n`);
  stdout.write(
    `  Files: ${created.length} created, ${updated.length} updated, ${skipped.length} skipped\n`,
  );
  switch (gitStatus) {
    case 'initialized':
      stdout.write('  Git:   initialized new repository\n');
      break;
    case 'existing':
      stdout.write('  Git:   using existing repository\n');
      break;
    case 'skipped':
      if (noGit) {
        stdout.write('  Git:   skipped (--no-git)\n');
      }
      break;
    case 'unavailable':
      break;
    default: {
      const _exhaustive: never = gitStatus;
      void _exhaustive;
    }
  }

  for (const warn of existingUserWarnings) {
    stdout.write(`  [WARN] ${warn}\n`);
  }
  for (const warn of warnings) {
    stderr.write(`[WARN] ${warn}\n`);
  }

  const resolvedCwd = resolveRealCwd(cwd);
  const nextSteps: string[] = [];
  if (workspace.rootDir !== resolvedCwd) {
    const relTarget = path.relative(resolvedCwd, workspace.rootDir);
    const displayTarget =
      relTarget && !relTarget.startsWith('..') && !path.isAbsolute(relTarget)
        ? relTarget
        : workspace.rootDir;
    const cdArg = /\s/.test(displayTarget) ? `"${displayTarget}"` : displayTarget;
    nextSteps.push(`Enter your workspace: cd ${cdArg}`);
  }
  nextSteps.push(
    'Start a session at the workspace root and tell the main bot what you want to work on, or edit USER.md and BOT.md directly.',
  );
  nextSteps.push(`Run '${CLI_BIN} doctor' to verify workspace health.`);
  nextSteps.push(`Add sub-bots anytime with '${CLI_BIN} init --bot <bot-id>'.`);
  nextSteps.push(
    'Built-in skills silibot-add-bot, silibot-doctor, and silibot-update are ready in .agents/skills/ and .claude/skills/.',
  );
  nextSteps.push(
    'Optional third-party skills are NOT auto-installed; see skills.json or use the `skills` CLI after manual review.',
  );

  stdout.write('\nNext steps:\n');
  nextSteps.forEach((step, idx) => {
    stdout.write(`  ${idx + 1}. ${step}\n`);
  });
  stdout.write(
    '\nSecurity reminder: Keep your personal sili-bot Git repository PRIVATE (it holds personal notes, preferences, and bot state; never commit .env files).\n',
  );
}

async function runInitBot({
  args,
  flags,
  cwd,
  stdout,
  stderr,
}: {
  args: readonly string[];
  flags: CliFlags;
  cwd: string;
  stdout: WritableStreamLike;
  stderr: WritableStreamLike;
}): Promise<number> {
  if (flags['no-git']) {
    stderr.write('Error: Flag --no-git cannot be used with --bot.\n');
    return 1;
  }
  if (args.length > 0) {
    stderr.write('Error: Unexpected positional argument(s) when using --bot.\n');
    printInitUsage(stderr);
    return 1;
  }

  const botId = (flags.bot ?? '').trim();
  const idCheck = validateBotId(botId);
  if (!idCheck.ok) {
    stderr.write(`Error: ${idCheck.error}\n`);
    return 1;
  }

  const clone = typeof flags.clone === 'string' && flags.clone.trim() ? flags.clone.trim() : null;
  const description = typeof flags.description === 'string' ? flags.description.trim() : '';

  let workspace: Workspace;
  try {
    workspace = Workspace.open(cwd);
    workspace.readManifest();
  } catch (err: unknown) {
    stderr.write(`Error: ${getErrorMessage(err)}\n`);
    return 1;
  }

  const source: BotSource = clone
    ? { kind: 'clone', sourceBotId: clone }
    : { kind: 'blank' };

  try {
    const result = await workspace.withLock(() => {
      workspace.assertNoPendingUpdate();
      const manifest = workspace.readManifest();
      assertCliNotOlder(manifest);
      // The new bot's kernel relies on rules that a workspace from an older version may lack.
      const gitignoreStatus = workspace.syncGitignore(readGitignoreBlock());
      return { ...addBot(workspace, manifest, { botId, source, description }), gitignoreStatus };
    });

    const modeLabel = result.mode === 'clone' ? `cloned from '${clone}'` : 'blank scaffold';

    stdout.write(`Created bot '${result.botId}' (${modeLabel}) at bots/${result.botId}/\n`);
    stdout.write(`  Managed kernel: ${result.managedAgentsRel}\n`);
    stdout.write(`  Files created:  ${result.createdFiles.length}\n`);
    if (result.gitignoreStatus !== 'skipped') {
      stdout.write('  Refreshed the managed block in .gitignore.\n');
    }
    if (result.notCopied.length > 0) {
      stdout.write(`  Not copied from '${clone}': ${result.notCopied.join(', ')}\n`);
      stdout.write('    A clone takes only BOT.md, .env.example, scripts/, and skills, without files whose names mark them as credentials.\n');
    }
    stdout.write('\nNext steps:\n');
    stdout.write(
      `  1. Start a session in bots/${result.botId}/ (or delegate to '${result.botId}') and give it its first task, or edit bots/${result.botId}/BOT.md directly\n`,
    );
    stdout.write(
      `  2. Set real secrets in bots/${result.botId}/.env if needed (never commit .env)\n`,
    );
    return 0;
  } catch (err: unknown) {
    stderr.write(`Error: ${getErrorMessage(err)}\n`);
    return 1;
  }
}

async function runInitWorkspace({
  args,
  flags,
  cwd,
  stdout,
  stderr,
}: {
  args: readonly string[];
  flags: CliFlags;
  cwd: string;
  stdout: WritableStreamLike;
  stderr: WritableStreamLike;
}): Promise<number> {
  if (flags.clone !== undefined || flags.description !== undefined) {
    stderr.write('Error: --clone and --description require --bot <bot-id>.\n');
    return 1;
  }
  if (args.length > 1) {
    stderr.write('Error: Expected at most one [targetDir] argument.\n');
    printInitUsage(stderr);
    return 1;
  }

  const targetDir = path.resolve(cwd, args[0] || DEFAULT_WORKSPACE_DIR);
  if (!existsPath(path.join(targetDir, MANIFEST_FILE))) {
    const enclosingRoot = Workspace.findEnclosingRoot(targetDir);
    if (enclosingRoot) {
      stderr.write(
        `Error: '${targetDir}' is inside the existing workspace '${enclosingRoot}'; workspaces cannot be nested.\n` +
          `  To add a bot:              ${CLI_BIN} init --bot <bot-id>\n` +
          `  To repair that workspace:  ${CLI_BIN} init "${enclosingRoot}"\n`,
      );
      return 1;
    }
  }

  let workspace: Workspace;
  try {
    workspace = Workspace.init(targetDir);
  } catch (err: unknown) {
    stderr.write(`Error: ${getErrorMessage(err)}\n`);
    return 1;
  }

  if (workspace.hasManifest()) {
    try {
      workspace.readManifest();
    } catch (err: unknown) {
      stderr.write(`Error: ${getErrorMessage(err)}\n`);
      return 1;
    }
  }

  const gitignoreBlock = readGitignoreBlock();
  try {
    const gitignorePreview = workspace.planGitignoreSync(gitignoreBlock);
    switch (gitignorePreview.kind) {
      case 'symlink':
        stderr.write('Error: Refusing to modify .gitignore because it is a symlink.\n');
        return 1;
      case 'corrupt':
        stderr.write(
          `Error: Existing .gitignore has corrupt sili-bot markers: ${gitignorePreview.error}\n`,
        );
        return 1;
      case 'unchanged':
      case 'update':
        break;
      default: {
        const _exhaustive: never = gitignorePreview;
        void _exhaustive;
      }
    }
  } catch (err: unknown) {
    stderr.write(`Error: Unsafe .gitignore path: ${getErrorMessage(err)}\n`);
    return 1;
  }

  try {
    const outcome = await workspace.withLock(() => {
      workspace.assertNoPendingUpdate();
      const manifest = workspace.hasManifest()
        ? workspace.readManifest()
        : createEmptyManifest({ kitVersion: getKitVersion() });
      assertCliNotOlder(manifest);

      const created: string[] = [];
      const updated: string[] = [];
      const skipped: string[] = [];
      const existingUserWarnings: string[] = [];
      const warnings: string[] = [];

      let gitStatus: InitGitStatus = 'skipped';
      if (!flags['no-git']) {
        const gitRes = createGitAdapter(workspace.rootDir).init();
        gitStatus = gitRes.status;
        if (gitRes.status === 'unavailable') {
          warnings.push(
            `Could not initialize Git repository (${gitRes.reason}); continuing without git init.`,
          );
        }
      }

      for (const item of TIER1_MANAGED_FILES) {
        const tmpl = readManagedTemplate(item.template);
        if (!workspace.exists(item.relPath)) {
          workspace.writeAtomic(item.relPath, tmpl.content);
          manifest.managed[item.relPath] = {
            template: item.template,
            baseSha256: tmpl.sha256,
          };
          created.push(item.relPath);
        } else if (Object.prototype.hasOwnProperty.call(manifest.managed, item.relPath)) {
          skipped.push(item.relPath);
        } else {
          skipped.push(item.relPath);
          existingUserWarnings.push(
            `Existing user file '${item.relPath}' was left untouched (not managed). Run '${CLI_BIN} doctor' or '${CLI_BIN} update --accept ${item.relPath}' after reviewing.`,
          );
        }
      }

      const gitignoreSyncStatus = workspace.syncGitignore(gitignoreBlock);
      if (gitignoreSyncStatus === 'created') {
        created.push('.gitignore');
      } else if (gitignoreSyncStatus === 'updated') {
        updated.push('.gitignore');
      } else {
        skipped.push('.gitignore');
      }

      for (const relDir of REQUIRED_WORKSPACE_DIRS) {
        workspace.ensureDir(relDir);
      }

      for (const item of TIER2_SCAFFOLD_FILES) {
        const srcPath = assertSafeInsideRoot(TEMPLATES_DIR, item.template);
        const status = workspace.copyFileIfMissing(srcPath, item.relPath);
        if (status === 'created') {
          created.push(item.relPath);
        } else {
          skipped.push(item.relPath);
        }
      }

      workspace.writeManifest(manifest);

      return {
        gitStatus,
        created,
        updated,
        skipped,
        existingUserWarnings,
        warnings,
      };
    });

    renderInitSummary({
      stdout,
      stderr,
      workspace,
      cwd,
      noGit: Boolean(flags['no-git']),
      ...outcome,
    });
    return 0;
  } catch (err: unknown) {
    const message =
      getErrorCode(err) === 'CORRUPT_GITIGNORE'
        ? `Existing .gitignore has corrupt sili-bot markers: ${getErrorMessage(err)}`
        : getErrorMessage(err);
    stderr.write(`Error: ${message}\n`);
    return 1;
  }
}

/**
 * CLI adapter for `silibot init [targetDir] [--no-git]` and `silibot init --bot <bot-id>`.
 */
export async function runInit({
  args = [],
  flags = {},
  cwd = process.cwd(),
  stdout = process.stdout,
  stderr = process.stderr,
}: CliContext = {}): Promise<number> {
  if (flags.help || flags.h) {
    printInitUsage(stdout);
    return 0;
  }

  if (flags.bot !== undefined) {
    return runInitBot({ args, flags, cwd, stdout, stderr });
  }

  return runInitWorkspace({ args, flags, cwd, stdout, stderr });
}
