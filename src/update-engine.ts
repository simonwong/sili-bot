import fs from 'node:fs';
import path from 'node:path';
import {
  CLI_BIN,
  INTERNAL_DIR,
  MANIFEST_FILE,
  ROOT_ENV_TEMPLATE,
  SilibotError,
  TIER1_MANAGED_FILES,
  getErrorCode,
  getErrorMessage,
  getKitVersion,
} from './constants.js';
import { isPlainObject, isSafeRelativeManifestKey } from './manifest.js';
import { readGitignoreBlock, readManagedTemplate } from './templates.js';
import {
  createUnifiedDiff,
  extractEnvKeys,
  normalizeRelInput,
  normalizeText,
  parseJsonUnknown,
  sha256Text,
} from './text.js';
import type {
  ApplyUpdateResult,
  ConflictArtifactItem,
  ConflictArtifacts,
  GitAdapter,
  ManagedFileEntry,
  ManagedUpdateAction,
  Manifest,
  ManifestShaRefresh,
  MissingManagedFile,
  RecoveryResult,
  RecoveryTarget,
  Sha256Hex,
  UpdateAction,
  UpdateConflict,
  UpdateJournal,
  UpdatePlan,
} from './types.js';
import {
  Workspace,
  assertSafeInsideRoot,
  existsPath,
  isSymlinkPath,
  makeOpId,
  toPosixRel,
} from './workspace.js';

export const UPDATE_JOURNAL_REL = '.silibot/tmp/in-progress.json';

interface EntryEvalOutcome {
  blockingError?: string;
  action?: ManagedUpdateAction;
  conflict?: UpdateConflict;
  missingFile?: MissingManagedFile;
  upToDate?: string;
  keptLocal?: string;
  manifestShaRefresh?: ManifestShaRefresh | null;
  addedEnvKeys?: string[];
  warning?: string;
}

function resolveManagedTarget(
  workspace: Workspace,
  relPath: string,
  template: string,
): { ok: true; content: string; sha256: Sha256Hex } | { ok: false; blockingError: string } {
  try {
    if (workspace.isSymlink(relPath)) {
      return { ok: false, blockingError: `Refusing to update symlink target: '${relPath}'.` };
    }
    workspace.resolveSafe(relPath);
  } catch (err: unknown) {
    if (getErrorCode(err) === 'SYMLINK_FORBIDDEN') {
      return { ok: false, blockingError: `Refusing to update symlink target: '${relPath}'.` };
    }
    return {
      ok: false,
      blockingError: `Unsafe managed path '${relPath}': ${getErrorMessage(err)}`,
    };
  }

  try {
    const templateData = readManagedTemplate(template);
    return { ok: true, content: templateData.content, sha256: templateData.sha256 };
  } catch (err: unknown) {
    const code = getErrorCode(err);
    if (code === 'PATH_ESCAPE' || code === 'SYMLINK_FORBIDDEN') {
      return {
        ok: false,
        blockingError: `Unsafe template path '${template}' for '${relPath}': ${getErrorMessage(err)}`,
      };
    }
    return {
      ok: false,
      blockingError: `Missing upstream template '${template}' for managed file '${relPath}': ${getErrorMessage(err)}`,
    };
  }
}

function collectAddedEnvKeys(relPath: string, localNormalized: string, newContent: string): string[] {
  if (relPath !== ROOT_ENV_TEMPLATE) {
    return [];
  }
  const oldKeys = extractEnvKeys(localNormalized);
  const added: string[] = [];
  for (const key of extractEnvKeys(newContent)) {
    if (!oldKeys.has(key)) {
      added.push(key);
    }
  }
  return added;
}

function evaluateManagedEntry(
  workspace: Workspace,
  relPath: string,
  meta: ManagedFileEntry,
  acceptSet: ReadonlySet<string>,
  restoreMissing: boolean,
): EntryEvalOutcome {
  if (
    !meta ||
    typeof meta !== 'object' ||
    typeof meta.template !== 'string' ||
    typeof meta.baseSha256 !== 'string'
  ) {
    return { blockingError: `Invalid manifest entry for managed file '${relPath}'.` };
  }

  const target = resolveManagedTarget(workspace, relPath, meta.template);
  if (!target.ok) {
    return { blockingError: target.blockingError };
  }

  const { content: newContent, sha256: newSha } = target;
  const baseSha = meta.baseSha256;

  if (!workspace.exists(relPath)) {
    if (restoreMissing || acceptSet.has(relPath)) {
      return {
        action: {
          relPath,
          kind: 'restore-missing',
          template: meta.template,
          oldSha: null,
          baseSha,
          newSha,
          oldContent: null,
          newContent,
          isManagedEntry: true,
          existedBefore: false,
        },
      };
    }
    return { missingFile: { relPath, template: meta.template } };
  }

  const st = workspace.stat(relPath);
  if (!st.isFile()) {
    return { blockingError: `Managed path '${relPath}' is not a regular file.` };
  }

  const rawLocal = workspace.readText(relPath);
  const localNormalized = normalizeText(rawLocal);
  const localSha = sha256Text(localNormalized);

  if (localSha === newSha) {
    return {
      upToDate: relPath,
      manifestShaRefresh: baseSha !== newSha ? { relPath, newSha } : null,
    };
  }

  if (localSha === baseSha && newSha !== baseSha) {
    return {
      action: {
        relPath,
        kind: 'safe-update',
        template: meta.template,
        oldSha: localSha,
        baseSha,
        newSha,
        oldContent: rawLocal,
        newContent,
        isManagedEntry: true,
        existedBefore: true,
      },
      addedEnvKeys: collectAddedEnvKeys(relPath, localNormalized, newContent),
    };
  }

  if (localSha !== baseSha && newSha === baseSha) {
    return { keptLocal: relPath };
  }

  if (acceptSet.has(relPath)) {
    return {
      action: {
        relPath,
        kind: 'accepted-overwrite',
        template: meta.template,
        oldSha: localSha,
        baseSha,
        newSha,
        oldContent: rawLocal,
        newContent,
        isManagedEntry: true,
        existedBefore: true,
      },
      addedEnvKeys: collectAddedEnvKeys(relPath, localNormalized, newContent),
    };
  }

  return {
    conflict: {
      relPath,
      template: meta.template,
      oldContent: localNormalized,
      newContent,
    },
  };
}

function evaluateNewTier1Entry(
  workspace: Workspace,
  relPath: string,
  template: string,
  acceptSet: ReadonlySet<string>,
): EntryEvalOutcome {
  const target = resolveManagedTarget(workspace, relPath, template);
  if (!target.ok) {
    return { blockingError: target.blockingError };
  }

  const { content: newContent, sha256: newSha } = target;

  if (!workspace.exists(relPath)) {
    return {
      action: {
        relPath,
        kind: 'add-managed',
        template,
        oldSha: null,
        baseSha: null,
        newSha,
        oldContent: null,
        newContent,
        isManagedEntry: true,
        existedBefore: false,
      },
    };
  }

  const st = workspace.stat(relPath);
  if (!st.isFile()) {
    return { blockingError: `Managed path '${relPath}' is not a regular file.` };
  }

  const rawLocal = workspace.readText(relPath);
  const localNormalized = normalizeText(rawLocal);
  const localSha = sha256Text(localNormalized);

  if (acceptSet.has(relPath)) {
    return {
      action: {
        relPath,
        kind: 'accepted-overwrite',
        template,
        oldSha: localSha,
        baseSha: null,
        newSha,
        oldContent: rawLocal,
        newContent,
        isManagedEntry: true,
        existedBefore: true,
      },
      addedEnvKeys: collectAddedEnvKeys(relPath, localNormalized, newContent),
    };
  }

  return {
    warning: `Existing unmanaged file '${relPath}' was left untouched. Run '${CLI_BIN} update --accept ${relPath}' to adopt the managed template.`,
  };
}

/**
 * Compute an update plan for a sili-bot workspace without performing any filesystem writes.
 */
export function planUpdate(
  workspace: Workspace,
  manifest: Manifest,
  git: GitAdapter | null | undefined,
  { acceptSet = new Set<string>(), restoreMissing = false }: { acceptSet?: Iterable<string>; restoreMissing?: boolean } = {},
): UpdatePlan {
  const normalizedAccept = new Set<string>();
  for (const item of acceptSet) {
    const norm = normalizeRelInput(item);
    if (norm) {
      normalizedAccept.add(norm);
    }
  }

  const cliVersion = getKitVersion();
  const actions: UpdateAction[] = [];
  const conflicts: UpdateConflict[] = [];
  const missingFiles: MissingManagedFile[] = [];
  const upToDate: string[] = [];
  const keptLocal: string[] = [];
  const manifestShaRefreshes: ManifestShaRefresh[] = [];
  const blockingErrors: string[] = [];
  const warnings: string[] = [];
  const newEnvKeys: string[] = [];

  const recordOutcome = (outcome: EntryEvalOutcome): void => {
    if (outcome.blockingError) blockingErrors.push(outcome.blockingError);
    if (outcome.action) actions.push(outcome.action);
    if (outcome.conflict) conflicts.push(outcome.conflict);
    if (outcome.missingFile) missingFiles.push(outcome.missingFile);
    if (outcome.upToDate) upToDate.push(outcome.upToDate);
    if (outcome.keptLocal) keptLocal.push(outcome.keptLocal);
    if (outcome.manifestShaRefresh) manifestShaRefreshes.push(outcome.manifestShaRefresh);
    if (outcome.addedEnvKeys?.length) newEnvKeys.push(...outcome.addedEnvKeys);
    if (outcome.warning) warnings.push(outcome.warning);
  };

  for (const [relPath, meta] of Object.entries(manifest.managed)) {
    recordOutcome(
      evaluateManagedEntry(workspace, relPath, meta, normalizedAccept, restoreMissing),
    );
  }

  for (const spec of TIER1_MANAGED_FILES) {
    if (Object.prototype.hasOwnProperty.call(manifest.managed, spec.relPath)) {
      continue;
    }
    recordOutcome(
      evaluateNewTier1Entry(workspace, spec.relPath, spec.template, normalizedAccept),
    );
  }

  for (const botName of workspace.listUnregisteredBotDirs(manifest)) {
    warnings.push(
      `Unregistered bot directory 'bots/${botName}' found on disk — not adopted automatically.`,
    );
  }

  try {
    const gitignorePlan = workspace.planGitignoreSync(readGitignoreBlock());
    switch (gitignorePlan.kind) {
      case 'symlink':
        blockingErrors.push(gitignorePlan.error);
        break;
      case 'corrupt':
        blockingErrors.push(`Corrupt managed block in .gitignore: ${gitignorePlan.error}`);
        break;
      case 'unchanged':
        break;
      case 'update':
        if (gitignorePlan.existedBefore) {
          actions.push({
            relPath: '.gitignore',
            kind: 'gitignore-update',
            template: 'managed/gitignore.block',
            oldSha: sha256Text(gitignorePlan.existingContent),
            baseSha: null,
            newSha: sha256Text(gitignorePlan.nextContent),
            oldContent: gitignorePlan.existingContent,
            newContent: gitignorePlan.nextContent,
            isManagedEntry: false,
            existedBefore: true,
          });
        } else {
          actions.push({
            relPath: '.gitignore',
            kind: 'gitignore-update',
            template: 'managed/gitignore.block',
            oldSha: null,
            baseSha: null,
            newSha: sha256Text(gitignorePlan.nextContent),
            oldContent: gitignorePlan.existingContent,
            newContent: gitignorePlan.nextContent,
            isManagedEntry: false,
            existedBefore: false,
          });
        }
        break;
      default: {
        const _exhaustive: never = gitignorePlan;
        void _exhaustive;
      }
    }
  } catch (err: unknown) {
    blockingErrors.push(`Unsafe '.gitignore' path: ${getErrorMessage(err)}`);
  }

  const pathsToWrite = actions.map((a) => a.relPath);
  const dirtyTargets = git ? git.getDirtyFiles(pathsToWrite) : [];
  for (const item of dirtyTargets) {
    if (!normalizedAccept.has(item.relPath)) {
      warnings.push(
        `Targeted file '${item.relPath}' has uncommitted Git changes (${item.code.trim()}); a backup will be saved in .silibot/backups/ before updating.`,
      );
    }
  }

  return {
    cliVersion,
    actions,
    conflicts,
    missingFiles,
    upToDate,
    keptLocal,
    manifestShaRefreshes,
    blockingErrors,
    warnings,
    newEnvKeys,
  };
}

/**
 * Write candidate files and unified diffs for conflicted targets under `.silibot/tmp/<opId>/`.
 */
export function writeConflictArtifacts(
  workspace: Workspace,
  conflicts: readonly UpdateConflict[],
): ConflictArtifacts {
  const opId = makeOpId();
  const tmpOpRel = `${INTERNAL_DIR}/tmp/${opId}`;
  workspace.ensureDir(tmpOpRel);

  const items: ConflictArtifactItem[] = [];
  for (const conflict of conflicts) {
    const candidateRel = `${tmpOpRel}/candidates/${conflict.relPath}`;
    const diffRel = `${tmpOpRel}/diffs/${conflict.relPath}.diff`;
    const diffText = createUnifiedDiff(
      conflict.relPath,
      conflict.oldContent,
      conflict.newContent,
    );

    workspace.writeAtomic(candidateRel, conflict.newContent);
    workspace.writeAtomic(
      diffRel,
      diffText.endsWith('\n') ? diffText : `${diffText}\n`,
    );

    items.push({
      relPath: conflict.relPath,
      candidateRel,
      diffRel,
      diffText,
    });
  }

  return { opId, items };
}

/**
 * Execute an update plan with pre-write backups, recovery journaling, and manifest updates.
 */
export function applyUpdatePlan(
  workspace: Workspace,
  manifest: Manifest,
  plan: UpdatePlan,
): ApplyUpdateResult {
  const needsFileWrites = plan.actions.length > 0;
  const needsManifestUpdate =
    plan.actions.some((a) => a.isManagedEntry) ||
    plan.manifestShaRefreshes.length > 0 ||
    manifest.kitVersion !== plan.cliVersion;

  if (!needsFileWrites && !needsManifestUpdate) {
    return { backupDirRel: null, cliVersion: plan.cliVersion };
  }

  let backupDirRel: string | null = null;
  if (needsFileWrites) {
    const opId = makeOpId();
    backupDirRel = `${INTERNAL_DIR}/backups/${opId}`;
    const backupDirSafe = workspace.ensureDir(backupDirRel);
    workspace.ensureDir(`${INTERNAL_DIR}/tmp`);

    for (const action of plan.actions) {
      if (!action.existedBefore) {
        continue;
      }
      const backupDestRel = `${backupDirRel}/${action.relPath}`;
      const backupDestSafe = workspace.resolveSafe(backupDestRel);
      assertSafeInsideRoot(backupDirSafe, backupDestSafe);
      const buf = workspace.readBytes(action.relPath);
      workspace.writeAtomic(backupDestRel, buf);
    }

    if (workspace.exists(MANIFEST_FILE) && !workspace.isSymlink(MANIFEST_FILE)) {
      workspace.writeAtomic(
        `${backupDirRel}/${MANIFEST_FILE}`,
        workspace.readBytes(MANIFEST_FILE),
      );
    }

    const journal: UpdateJournal = {
      opId,
      createdAt: new Date().toISOString(),
      backupDir: backupDirRel,
      targets: plan.actions.map((a) => ({
        relPath: a.relPath,
        existedBefore: a.existedBefore,
      })),
    };
    workspace.writeAtomic(UPDATE_JOURNAL_REL, `${JSON.stringify(journal, null, 2)}\n`);

    for (const action of plan.actions) {
      workspace.resolveSafe(action.relPath);
      if (workspace.isSymlink(action.relPath)) {
        throw new SilibotError(
          'SYMLINK_FORBIDDEN',
          `Refusing to overwrite symlink '${action.relPath}' (changed during update).`,
        );
      }

      if (action.existedBefore) {
        if (!workspace.exists(action.relPath)) {
          throw new SilibotError(
            'CONCURRENT_MODIFICATION',
            `Managed file '${action.relPath}' disappeared during update; run '${CLI_BIN} update --recover'.`,
          );
        }
        if (workspace.sha256(action.relPath) !== action.oldSha) {
          throw new SilibotError(
            'CONCURRENT_MODIFICATION',
            `File '${action.relPath}' changed concurrently during update; run '${CLI_BIN} update --recover'.`,
          );
        }
      } else if (workspace.exists(action.relPath)) {
        throw new SilibotError(
          'CONCURRENT_MODIFICATION',
          `File '${action.relPath}' appeared concurrently during update; run '${CLI_BIN} update --recover'.`,
        );
      }

      workspace.writeAtomic(action.relPath, action.newContent);

      switch (action.kind) {
        case 'add-managed':
        case 'restore-missing':
        case 'safe-update':
        case 'accepted-overwrite': {
          const entry = manifest.managed[action.relPath];
          if (entry) {
            entry.template = action.template;
            entry.baseSha256 = action.newSha;
          } else {
            manifest.managed[action.relPath] = {
              template: action.template,
              baseSha256: action.newSha,
            };
          }
          break;
        }
        case 'gitignore-update':
          break;
        default: {
          const _exhaustive: never = action;
          void _exhaustive;
        }
      }
    }
  }

  for (const refresh of plan.manifestShaRefreshes) {
    const entry = manifest.managed[refresh.relPath];
    if (entry) {
      entry.baseSha256 = refresh.newSha;
    }
  }

  manifest.kitVersion = plan.cliVersion;
  workspace.writeManifest(manifest);

  if (needsFileWrites && workspace.exists(UPDATE_JOURNAL_REL)) {
    workspace.removeFile(UPDATE_JOURNAL_REL);
  }

  return { backupDirRel, cliVersion: plan.cliVersion };
}

function walkFilesRelative(baseDir: string, currentDir: string = baseDir, acc: string[] = []): string[] {
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    const abs = path.join(currentDir, entry.name);
    if (entry.isSymbolicLink() || isSymlinkPath(abs)) {
      continue;
    }
    if (entry.isDirectory()) {
      walkFilesRelative(baseDir, abs, acc);
    } else if (entry.isFile()) {
      acc.push(toPosixRel(baseDir, abs));
    }
  }
  return acc;
}

function readAndValidateJournal(workspace: Workspace): UpdateJournal | null {
  if (workspace.isSymlink(UPDATE_JOURNAL_REL)) {
    throw new SilibotError(
      'SYMLINK_FORBIDDEN',
      `Update journal (${UPDATE_JOURNAL_REL}) is a symlink.`,
    );
  }
  workspace.resolveSafe(UPDATE_JOURNAL_REL);

  if (!workspace.exists(UPDATE_JOURNAL_REL)) {
    return null;
  }

  let raw: string;
  try {
    raw = workspace.readText(UPDATE_JOURNAL_REL);
  } catch (err: unknown) {
    if (err instanceof SilibotError) throw err;
    throw new SilibotError(
      'INVALID_JOURNAL',
      `Failed to read update journal at ${UPDATE_JOURNAL_REL}: ${getErrorMessage(err)}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = parseJsonUnknown(raw);
  } catch (err: unknown) {
    throw new SilibotError(
      'INVALID_JOURNAL',
      `Corrupt update journal at ${UPDATE_JOURNAL_REL}: ${getErrorMessage(err)}`,
    );
  }

  if (
    !isPlainObject(parsed) ||
    typeof parsed.backupDir !== 'string' ||
    !parsed.backupDir.trim()
  ) {
    throw new SilibotError(
      'INVALID_JOURNAL',
      'Invalid update journal format (missing backupDir).',
    );
  }

  return {
    opId: typeof parsed.opId === 'string' ? parsed.opId : '',
    createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : '',
    backupDir: parsed.backupDir,
    targets: parsed.targets,
    files: parsed.files,
  };
}

function resolveValidatedBackupDir(
  workspace: Workspace,
  rawBackupDir: string,
): { backupDirSafe: string; backupDirRel: string } {
  let backupsBaseSafe: string;
  let backupDirSafe: string;
  try {
    backupsBaseSafe = workspace.resolveSafe(path.join(INTERNAL_DIR, 'backups'));
    backupDirSafe = workspace.resolveSafe(rawBackupDir);
  } catch (err: unknown) {
    const errCode = getErrorCode(err);
    const code = errCode === 'SYMLINK_FORBIDDEN' ? 'SYMLINK_FORBIDDEN' : 'PATH_ESCAPE';
    throw new SilibotError(code, `Unsafe backupDir in update journal: ${getErrorMessage(err)}`);
  }

  // Enforce containment inside .silibot/backups/ even if the directory does not exist yet.
  const relToBackups = path.relative(backupsBaseSafe, backupDirSafe);
  if (
    relToBackups === '' ||
    relToBackups === '..' ||
    relToBackups.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relToBackups)
  ) {
    throw new SilibotError(
      'PATH_ESCAPE',
      `Unsafe backupDir in update journal: must reside inside ${INTERNAL_DIR}/backups/.`,
    );
  }

  if (existsPath(backupsBaseSafe)) {
    assertSafeInsideRoot(backupsBaseSafe, backupDirSafe);
  }

  const backupDirRel = workspace.toRel(backupDirSafe);
  if (
    workspace.isSymlink(backupDirRel) ||
    !workspace.exists(backupDirRel) ||
    !workspace.stat(backupDirRel).isDirectory()
  ) {
    throw new SilibotError(
      'INVALID_BACKUP_DIR',
      `Backup directory from journal does not exist: ${rawBackupDir}`,
    );
  }

  return { backupDirSafe, backupDirRel };
}

function parseRecoveryTargets(
  workspace: Workspace,
  journal: UpdateJournal,
  backupDirSafe: string,
  backupDirRel: string,
): RecoveryTarget[] {
  const rawTargets = Array.isArray(journal.targets)
    ? journal.targets
    : Array.isArray(journal.files)
      ? journal.files
      : null;

  const targets: RecoveryTarget[] = [];
  const seen = new Set<string>();

  if (rawTargets && rawTargets.length > 0) {
    for (const item of rawTargets) {
      let rawRel: unknown;
      let existedBefore = true;
      if (typeof item === 'string') {
        rawRel = item;
      } else if (isPlainObject(item)) {
        rawRel = item.relPath ?? item.path ?? '';
        existedBefore = item.existedBefore !== false;
      } else {
        throw new SilibotError('INVALID_JOURNAL', 'Invalid target entry in update journal.');
      }

      const relPath = normalizeRelInput(rawRel);
      if (!isSafeRelativeManifestKey(relPath)) {
        throw new SilibotError(
          'PATH_ESCAPE',
          `Refusing to recover unsafe path '${String(rawRel)}'.`,
        );
      }
      if (!seen.has(relPath)) {
        seen.add(relPath);
        targets.push({ relPath, existedBefore });
      }
    }
  } else {
    for (const relPath of walkFilesRelative(backupDirSafe)) {
      if (!isSafeRelativeManifestKey(relPath)) {
        throw new SilibotError('PATH_ESCAPE', `Refusing to recover unsafe backup path '${relPath}'.`);
      }
      if (!seen.has(relPath)) {
        seen.add(relPath);
        targets.push({ relPath, existedBefore: true });
      }
    }
  }

  const manifestBackupRel = `${backupDirRel}/${MANIFEST_FILE}`;
  if (
    workspace.exists(manifestBackupRel) &&
    !workspace.isSymlink(manifestBackupRel) &&
    !seen.has(MANIFEST_FILE) &&
    isSafeRelativeManifestKey(MANIFEST_FILE)
  ) {
    seen.add(MANIFEST_FILE);
    targets.push({ relPath: MANIFEST_FILE, existedBefore: true });
  }

  return targets;
}

/**
 * Inspect or execute recovery from an interrupted update recorded in `.silibot/tmp/in-progress.json`.
 */
export function recoverUpdate(
  workspace: Workspace,
  { dryRun = false }: { dryRun?: boolean } = {},
): RecoveryResult {
  const journal = readAndValidateJournal(workspace);
  if (!journal) {
    return { kind: 'nothing' };
  }

  const opId = journal.opId;
  const { backupDirSafe, backupDirRel } = resolveValidatedBackupDir(workspace, journal.backupDir);
  const targets = parseRecoveryTargets(workspace, journal, backupDirSafe, backupDirRel);

  if (dryRun) {
    return {
      kind: 'dry-run',
      opId,
      backupDirRel,
      targets,
    };
  }

  const restored: string[] = [];
  const removed: string[] = [];

  for (const target of targets) {
    workspace.resolveSafe(target.relPath);
    if (workspace.isSymlink(target.relPath)) {
      throw new SilibotError(
        'SYMLINK_FORBIDDEN',
        `Refusing to recover symlink path '${target.relPath}'.`,
      );
    }

    if (target.existedBefore) {
      const backupFileRel = `${backupDirRel}/${target.relPath}`;
      const backupFileSafe = workspace.resolveSafe(backupFileRel);
      assertSafeInsideRoot(backupDirSafe, backupFileSafe);
      if (
        workspace.exists(backupFileRel) &&
        !workspace.isSymlink(backupFileRel) &&
        workspace.stat(backupFileRel).isFile()
      ) {
        const buf = workspace.readBytes(backupFileRel);
        workspace.writeAtomic(target.relPath, buf);
        restored.push(target.relPath);
      }
    } else if (workspace.exists(target.relPath) && workspace.removeFile(target.relPath)) {
      removed.push(target.relPath);
    }
  }

  workspace.removeFile(UPDATE_JOURNAL_REL);

  return {
    kind: 'recovered',
    opId,
    restored,
    removed,
  };
}
