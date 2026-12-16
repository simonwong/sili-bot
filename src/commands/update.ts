import { CLI_BIN, ROOT_ENV_TEMPLATE, getErrorMessage } from '../constants.js';
import { createGitAdapter } from '../git.js';
import { normalizeRelInput } from '../text.js';
import type {
  ApplyUpdateResult,
  CliContext,
  ConflictArtifacts,
  Manifest,
  RecoveryResult,
  UpdatePlan,
  WritableStreamLike,
} from '../types.js';
import {
  UPDATE_JOURNAL_REL,
  applyUpdatePlan,
  planUpdate,
  recoverUpdate,
  writeConflictArtifacts,
} from '../update-engine.js';
import { Workspace } from '../workspace.js';

function parseAcceptSet(val: string | string[] | undefined): Set<string> {
  if (!val) return new Set();
  const arr = Array.isArray(val) ? val : [val];
  const out = new Set<string>();
  for (const item of arr) {
    const norm = normalizeRelInput(item);
    if (norm) out.add(norm);
  }
  return out;
}

function printRecoveryResult(result: RecoveryResult, stdout: WritableStreamLike): number {
  switch (result.kind) {
    case 'nothing':
      stdout.write('No incomplete update journal found. Nothing to recover.\n');
      return 0;
    case 'dry-run':
      stdout.write(`Recovery plan (dry-run) for operation ${result.opId || '(unknown)'}:\n`);
      stdout.write(`  Backup dir: ${result.backupDirRel}\n`);
      for (const target of result.targets) {
        stdout.write(`  - ${target.existedBefore ? 'restore' : 'remove'}: ${target.relPath}\n`);
      }
      return 0;
    case 'recovered':
      stdout.write(`Recovered incomplete update ${result.opId || ''}.\n`);
      if (result.restored.length > 0) {
        stdout.write(`  Restored (${result.restored.length}): ${result.restored.join(', ')}\n`);
      }
      if (result.removed.length > 0) {
        stdout.write(
          `  Removed newly-created files (${result.removed.length}): ${result.removed.join(', ')}\n`,
        );
      }
      stdout.write(`  Cleared journal: ${UPDATE_JOURNAL_REL}\n`);
      return 0;
    default: {
      const _exhaustive: never = result;
      return _exhaustive;
    }
  }
}

function printDryRunPlan(
  plan: UpdatePlan,
  manifest: Manifest,
  stdout: WritableStreamLike,
  stderr: WritableStreamLike,
): number {
  stdout.write('sili-bot update plan (--check / dry-run)\n');
  stdout.write(`  CLI version:      ${plan.cliVersion}\n`);
  stdout.write(`  Instance version: ${manifest.kitVersion}\n`);
  stdout.write(`  Planned writes:   ${plan.actions.length}\n`);
  for (const action of plan.actions) {
    stdout.write(`    [${action.kind}] ${action.relPath}\n`);
  }
  if (plan.upToDate.length > 0) {
    stdout.write(`  Up to date:       ${plan.upToDate.length}\n`);
  }
  if (plan.keptLocal.length > 0) {
    stdout.write(`  Local edits kept: ${plan.keptLocal.join(', ')}\n`);
  }
  if (plan.missingFiles.length > 0) {
    stdout.write(
      `  Missing (not auto-restored): ${plan.missingFiles.map((m) => m.relPath).join(', ')} (pass --restore-missing to restore)\n`,
    );
  }
  if (plan.conflicts.length > 0) {
    stdout.write(`  Conflicts (${plan.conflicts.length}):\n`);
    for (const conflict of plan.conflicts) {
      stdout.write(
        `    [conflict] ${conflict.relPath} (run '${CLI_BIN} update --accept ${conflict.relPath}' to accept upstream)\n`,
      );
    }
  }
  if (plan.newEnvKeys.length > 0) {
    stdout.write(`  New ENV keys in ${ROOT_ENV_TEMPLATE}: ${plan.newEnvKeys.join(', ')}\n`);
  }
  for (const warning of plan.warnings) {
    stdout.write(`  [WARN] ${warning}\n`);
  }
  for (const errMsg of plan.blockingErrors) {
    stderr.write(`  [ERR] ${errMsg}\n`);
  }
  return plan.blockingErrors.length > 0 || plan.conflicts.length > 0 ? 1 : 0;
}

function printConflictReport(artifacts: ConflictArtifacts, stderr: WritableStreamLike): void {
  stderr.write(
    `Update halted due to ${artifacts.items.length} conflict(s). No instance files were modified.\n`,
  );
  for (const item of artifacts.items) {
    stderr.write(`\n[CONFLICT] ${item.relPath}\n`);
    stderr.write(`  Candidate: ${item.candidateRel}\n`);
    stderr.write(`  Diff file: ${item.diffRel}\n`);
    const diffLines = item.diffText.split('\n');
    for (const line of diffLines.slice(0, 24)) {
      stderr.write(`  ${line}\n`);
    }
    if (diffLines.length > 24) {
      stderr.write('  ... (see full diff file above)\n');
    }
    stderr.write(
      `  To accept upstream (with backup): ${CLI_BIN} update --accept ${item.relPath}\n`,
    );
  }
  if (artifacts.items.length > 1) {
    const acceptAllFlags = artifacts.items.map((item) => `--accept ${item.relPath}`).join(' ');
    stderr.write(`\nTo accept all conflicts: ${CLI_BIN} update ${acceptAllFlags}\n`);
  }
}

function printCommonNotices(plan: UpdatePlan, stdout: WritableStreamLike): void {
  if (plan.keptLocal.length > 0) {
    stdout.write(`  Local edits preserved: ${plan.keptLocal.join(', ')}\n`);
  }
  if (plan.missingFiles.length > 0) {
    stdout.write(
      `  Missing managed files skipped: ${plan.missingFiles.map((m) => m.relPath).join(', ')} (pass --restore-missing to restore)\n`,
    );
  }
  if (plan.newEnvKeys.length > 0) {
    stdout.write(
      `\n[NOTICE] New environment keys added to ${ROOT_ENV_TEMPLATE}: ${plan.newEnvKeys.join(', ')}\n` +
        '  Review and copy any needed keys into your local .env file.\n',
    );
  }
  for (const warning of plan.warnings) {
    stdout.write(`  [WARN] ${warning}\n`);
  }
}

function printSuccessSummary(
  plan: UpdatePlan,
  result: ApplyUpdateResult,
  stdout: WritableStreamLike,
): void {
  stdout.write(`Updated sili-bot instance to v${result.cliVersion}.\n`);
  if (plan.actions.length > 0) {
    stdout.write(`  Updated files (${plan.actions.length}):\n`);
    for (const action of plan.actions) {
      stdout.write(`    [${action.kind}] ${action.relPath}\n`);
    }
  }
  if (result.backupDirRel) {
    stdout.write(`  Backup saved: ${result.backupDirRel}/\n`);
  }
  printCommonNotices(plan, stdout);
  stdout.write(
    '\nReminder: Third-party skills are managed separately via the `skills` CLI (see skills.json); silibot update never auto-installs skills.\n',
  );
}

/**
 * CLI adapter for `silibot update`.
 */
export async function runUpdate({
  args = [],
  flags = {},
  cwd = process.cwd(),
  stdout = process.stdout,
  stderr = process.stderr,
}: CliContext = {}): Promise<number> {
  if (flags.help || flags.h) {
    stdout.write(
      `Usage: ${CLI_BIN} update [--check | --dry-run] [--accept <relPath>] [--restore-missing] [--recover]\n`,
    );
    return 0;
  }

  if (flags.force || args.includes('--force')) {
    stderr.write(
      `Error: Global '--force' is intentionally not supported. Review conflicts and use '${CLI_BIN} update --accept <relPath>' for specific files.\n`,
    );
    return 1;
  }

  const dryRun = Boolean(flags.check || flags['dry-run']);
  const recoverMode = Boolean(flags.recover);
  const restoreMissing = Boolean(flags['restore-missing']);
  const acceptSet = parseAcceptSet(flags.accept);

  let workspace: Workspace;
  let initialManifest: Manifest | null = null;
  try {
    workspace = Workspace.open(cwd);
    if (!recoverMode) {
      initialManifest = workspace.readManifest();
    }
  } catch (err: unknown) {
    stderr.write(`Error: ${getErrorMessage(err)}\n`);
    return 1;
  }

  const execute = (): number => {
    if (recoverMode) {
      return printRecoveryResult(recoverUpdate(workspace, { dryRun }), stdout);
    }

    if (workspace.isSymlink(UPDATE_JOURNAL_REL)) {
      stderr.write(`Error: Update journal (${UPDATE_JOURNAL_REL}) is a symlink.\n`);
      return 1;
    }
    workspace.resolveSafe(UPDATE_JOURNAL_REL);
    if (workspace.exists(UPDATE_JOURNAL_REL)) {
      stderr.write(
        `Error: Found incomplete update journal at ${UPDATE_JOURNAL_REL}. Run '${CLI_BIN} update --recover' first to restore backed-up files and clear the journal.\n`,
      );
      return 1;
    }

    const manifest = dryRun && initialManifest ? initialManifest : workspace.readManifest();
    const git = createGitAdapter(workspace.rootDir);
    const plan = planUpdate(workspace, manifest, git, { acceptSet, restoreMissing });

    if (dryRun) {
      return printDryRunPlan(plan, manifest, stdout, stderr);
    }

    if (plan.blockingErrors.length > 0) {
      for (const errMsg of plan.blockingErrors) {
        stderr.write(`Error: ${errMsg}\n`);
      }
      stderr.write('Update halted; no instance files were modified.\n');
      return 1;
    }

    if (plan.conflicts.length > 0) {
      printConflictReport(writeConflictArtifacts(workspace, plan.conflicts), stderr);
      return 1;
    }

    const needsFileWrites = plan.actions.length > 0;
    const needsManifestUpdate =
      plan.actions.some((a) => a.isManagedEntry) ||
      plan.manifestShaRefreshes.length > 0 ||
      manifest.kitVersion !== plan.cliVersion;

    if (!needsFileWrites && !needsManifestUpdate) {
      stdout.write(`sili-bot instance is already up to date (v${plan.cliVersion}).\n`);
      printCommonNotices(plan, stdout);
      return 0;
    }

    const result = applyUpdatePlan(workspace, manifest, plan);
    printSuccessSummary(plan, result, stdout);
    return 0;
  };

  try {
    // Dry-run makes ZERO filesystem writes (do not acquire lock or create .silibot/).
    return dryRun ? execute() : await workspace.withLock(execute);
  } catch (err: unknown) {
    stderr.write(`Error: ${getErrorMessage(err)}\n`);
    return 1;
  }
}
