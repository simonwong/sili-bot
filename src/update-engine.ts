import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  CLI_BIN,
  INTERNAL_DIR,
  MANIFEST_FILE,
  ROOT_ENV_TEMPLATE,
  SilibotError,
  TIER1_MANAGED_FILES,
  UPDATE_JOURNAL_REL,
  getErrorCode,
  getErrorMessage,
  getKitVersion,
  shippedTemplateFor,
} from './constants.js';
import {
  assertCliNotOlder,
  isPlainObject,
  isSafeRelativeManifestKey,
  parseManifest,
  serializeManifest,
} from './manifest.js';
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

/** Exact hash for recovery. `sha256Text` ignores line endings, which may be all that someone edited. */
function sha256Bytes(content: string | Buffer): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

interface EntryEvalOutcome {
  blockingError?: string;
  action?: ManagedUpdateAction;
  conflict?: UpdateConflict;
  missingFile?: MissingManagedFile;
  upToDate?: string;
  keptLocal?: string;
  manifestShaRefresh?: ManifestShaRefresh | null;
  unmanaged?: string;
  addedEnvKeys?: string[];
  warning?: string;
}

interface UpdateSelection {
  accept: ReadonlySet<string>;
  keep: ReadonlySet<string>;
  restoreMissing: boolean;
}

function describeUnsafeTarget(workspace: Workspace, relPath: string): string | null {
  try {
    if (workspace.isSymlink(relPath)) {
      return `Refusing to update symlink target: '${relPath}'.`;
    }
    workspace.resolveSafe(relPath);
    return null;
  } catch (err: unknown) {
    return getErrorCode(err) === 'SYMLINK_FORBIDDEN'
      ? `Refusing to update symlink target: '${relPath}'.`
      : `Unsafe managed path '${relPath}': ${getErrorMessage(err)}`;
  }
}

function resolveManagedTarget(
  workspace: Workspace,
  relPath: string,
  template: string,
): { ok: true; content: string; sha256: Sha256Hex } | { ok: false; blockingError: string } {
  const unsafe = describeUnsafeTarget(workspace, relPath);
  if (unsafe) {
    return { ok: false, blockingError: unsafe };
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

/**
 * Decide what happens to a manifest entry whose path this kit no longer ships.
 */
function evaluateRetiredEntry(
  workspace: Workspace,
  relPath: string,
  template: string,
  baseSha: string,
  { accept, keep }: UpdateSelection,
): EntryEvalOutcome {
  const unsafe = describeUnsafeTarget(workspace, relPath);
  if (unsafe) {
    return { blockingError: unsafe };
  }
  if (!workspace.exists(relPath)) {
    return { unmanaged: relPath };
  }
  if (!workspace.stat(relPath).isFile()) {
    return { blockingError: `Managed path '${relPath}' is not a regular file.` };
  }

  const rawLocal = workspace.readText(relPath);
  const localSha = sha256Text(rawLocal);
  if (keep.has(relPath) || (localSha !== baseSha && !accept.has(relPath))) {
    return {
      unmanaged: relPath,
      warning: `'${relPath}' is no longer shipped by sili-bot. Your copy was kept and is now yours to maintain or delete.`,
    };
  }
  return {
    action: {
      relPath,
      kind: 'retire-managed',
      template,
      oldSha: localSha,
      baseSha,
      newSha: null,
      oldContent: rawLocal,
      newContent: null,
      isManagedEntry: true,
      existedBefore: true,
    },
  };
}

function evaluateManagedEntry(
  workspace: Workspace,
  relPath: string,
  meta: ManagedFileEntry,
  selection: UpdateSelection,
): EntryEvalOutcome {
  if (
    !meta ||
    typeof meta !== 'object' ||
    typeof meta.template !== 'string' ||
    typeof meta.baseSha256 !== 'string'
  ) {
    return { blockingError: `Invalid manifest entry for managed file '${relPath}'.` };
  }

  const baseSha = meta.baseSha256;
  // The kit, not the manifest, decides which template belongs to a path, so templates can be renamed.
  const template = shippedTemplateFor(relPath);
  if (template === null) {
    return evaluateRetiredEntry(workspace, relPath, meta.template, baseSha, selection);
  }

  const target = resolveManagedTarget(workspace, relPath, template);
  if (!target.ok) {
    return { blockingError: target.blockingError };
  }

  const { content: newContent, sha256: newSha } = target;
  const { accept, keep, restoreMissing } = selection;

  if (!workspace.exists(relPath)) {
    if (restoreMissing || accept.has(relPath)) {
      return {
        action: {
          relPath,
          kind: 'restore-missing',
          template,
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
    return { missingFile: { relPath, template } };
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
      manifestShaRefresh:
        baseSha !== newSha || meta.template !== template ? { relPath, template, newSha } : null,
    };
  }

  if (keep.has(relPath)) {
    // Recording the new upstream hash as the baseline settles this conflict until upstream changes again.
    return { keptLocal: relPath, manifestShaRefresh: { relPath, template, newSha } };
  }

  if (localSha === baseSha) {
    return {
      action: {
        relPath,
        kind: 'safe-update',
        template,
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

  if (accept.has(relPath)) {
    return {
      action: {
        relPath,
        kind: 'accepted-overwrite',
        template,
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

  if (newSha === baseSha) {
    return { keptLocal: relPath };
  }

  return {
    conflict: {
      relPath,
      template,
      oldContent: localNormalized,
      newContent,
    },
  };
}

function evaluateNewTier1Entry(
  workspace: Workspace,
  relPath: string,
  template: string,
  { accept, keep }: UpdateSelection,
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

  if (keep.has(relPath)) {
    return { keptLocal: relPath, manifestShaRefresh: { relPath, template, newSha } };
  }

  if (accept.has(relPath)) {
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
    warning: `Existing unmanaged file '${relPath}' was left untouched. Run '${CLI_BIN} update --accept ${relPath}' to adopt the managed template, or '--keep ${relPath}' to keep your version.`,
  };
}

function normalizePathSet(items: Iterable<string>): Set<string> {
  const out = new Set<string>();
  for (const item of items) {
    const norm = normalizeRelInput(item);
    if (norm) {
      out.add(norm);
    }
  }
  return out;
}

/**
 * Report `--accept` / `--keep` paths that cannot take effect, so that a typo never passes silently.
 */
function findSelectionErrors(
  workspace: Workspace,
  manifest: Manifest,
  { accept, keep }: UpdateSelection,
): string[] {
  const isKnown = (relPath: string): boolean =>
    Object.prototype.hasOwnProperty.call(manifest.managed, relPath) ||
    TIER1_MANAGED_FILES.some((spec) => spec.relPath === relPath);

  const errors: string[] = [];
  for (const relPath of accept) {
    if (keep.has(relPath)) {
      errors.push(`'${relPath}' was passed to both --accept and --keep.`);
    } else if (!isKnown(relPath)) {
      errors.push(`--accept '${relPath}': not a file managed by sili-bot.`);
    }
  }
  for (const relPath of keep) {
    if (accept.has(relPath)) {
      continue;
    }
    if (!isKnown(relPath)) {
      errors.push(`--keep '${relPath}': not a file managed by sili-bot.`);
    } else if (!workspace.exists(relPath)) {
      errors.push(`--keep '${relPath}': the file does not exist, so there is no local version to keep.`);
    }
  }
  return errors;
}

/**
 * Compute an update plan for a sili-bot workspace without performing any filesystem writes.
 */
export function planUpdate(
  workspace: Workspace,
  manifest: Manifest,
  git: GitAdapter | null | undefined,
  {
    acceptSet = [],
    keepSet = [],
    restoreMissing = false,
  }: { acceptSet?: Iterable<string>; keepSet?: Iterable<string>; restoreMissing?: boolean } = {},
): UpdatePlan {
  const selection: UpdateSelection = {
    accept: normalizePathSet(acceptSet),
    keep: normalizePathSet(keepSet),
    restoreMissing,
  };

  const cliVersion = getKitVersion();
  const actions: UpdateAction[] = [];
  const conflicts: UpdateConflict[] = [];
  const missingFiles: MissingManagedFile[] = [];
  const upToDate: string[] = [];
  const keptLocal: string[] = [];
  const manifestShaRefreshes: ManifestShaRefresh[] = [];
  const unmanaged: string[] = [];
  const blockingErrors: string[] = findSelectionErrors(workspace, manifest, selection);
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
    if (outcome.unmanaged) unmanaged.push(outcome.unmanaged);
    if (outcome.addedEnvKeys?.length) newEnvKeys.push(...outcome.addedEnvKeys);
    if (outcome.warning) warnings.push(outcome.warning);
  };

  for (const [relPath, meta] of Object.entries(manifest.managed)) {
    recordOutcome(evaluateManagedEntry(workspace, relPath, meta, selection));
  }

  for (const spec of TIER1_MANAGED_FILES) {
    if (Object.prototype.hasOwnProperty.call(manifest.managed, spec.relPath)) {
      continue;
    }
    recordOutcome(evaluateNewTier1Entry(workspace, spec.relPath, spec.template, selection));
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
    if (!selection.accept.has(item.relPath)) {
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
    unmanaged,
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
 * Return true when applying `plan` would change any workspace file or the manifest.
 */
export function planHasChanges(plan: UpdatePlan, manifest: Manifest): boolean {
  return (
    plan.actions.length > 0 ||
    plan.manifestShaRefreshes.length > 0 ||
    plan.unmanaged.length > 0 ||
    manifest.kitVersion !== plan.cliVersion
  );
}

/**
 * Execute an update plan with pre-write backups, recovery journaling, and manifest updates.
 */
export function applyUpdatePlan(
  workspace: Workspace,
  manifest: Manifest,
  plan: UpdatePlan,
): ApplyUpdateResult {
  if (!planHasChanges(plan, manifest)) {
    return { backupDirRel: null, cliVersion: plan.cliVersion };
  }
  const needsFileWrites = plan.actions.length > 0;
  // Settled before any write, so that the journal can record exactly what will be written.
  applyPlanToManifest(manifest, plan);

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
      workspace.writeAtomic(backupDestRel, buf, { mode: workspace.stat(action.relPath).mode & 0o777 });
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
      targets: [
        ...plan.actions.map((a) => ({
          relPath: a.relPath,
          existedBefore: a.existedBefore,
          newSha: a.newContent === null ? null : sha256Bytes(a.newContent),
        })),
        {
          relPath: MANIFEST_FILE,
          existedBefore: true,
          newSha: sha256Bytes(serializeManifest(manifest)),
        },
      ],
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

      if (action.kind === 'retire-managed') {
        workspace.removeFile(action.relPath);
      } else {
        workspace.writeAtomic(action.relPath, action.newContent);
      }
    }
  }

  workspace.writeManifest(manifest);

  if (needsFileWrites && workspace.exists(UPDATE_JOURNAL_REL)) {
    workspace.removeFile(UPDATE_JOURNAL_REL);
  }

  return { backupDirRel, cliVersion: plan.cliVersion };
}

function applyPlanToManifest(manifest: Manifest, plan: UpdatePlan): void {
  for (const action of plan.actions) {
    if (action.kind === 'retire-managed') {
      delete manifest.managed[action.relPath];
    } else if (action.kind !== 'gitignore-update') {
      setManagedBaseline(manifest, action.relPath, action.template, action.newSha);
    }
  }
  for (const refresh of plan.manifestShaRefreshes) {
    setManagedBaseline(manifest, refresh.relPath, refresh.template, refresh.newSha);
  }
  for (const relPath of plan.unmanaged) {
    delete manifest.managed[relPath];
  }
  manifest.kitVersion = plan.cliVersion;
}

function setManagedBaseline(
  manifest: Manifest,
  relPath: string,
  template: string,
  baseSha256: Sha256Hex,
): void {
  manifest.managed[relPath] = { ...manifest.managed[relPath], template, baseSha256 };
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
      let newSha: string | null | undefined;
      if (typeof item === 'string') {
        rawRel = item;
      } else if (isPlainObject(item)) {
        rawRel = item.relPath ?? item.path ?? '';
        existedBefore = item.existedBefore !== false;
        if (typeof item.newSha === 'string' || item.newSha === null) {
          newSha = item.newSha;
        }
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
        targets.push({ relPath, existedBefore, ...(newSha !== undefined ? { newSha } : {}) });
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
 * Return true unless the file at `target` is provably the pre-update version or what the update wrote.
 * Anything else may be someone's edit, so recovery must not overwrite or delete it. Journals from
 * v0.1.0 do not record what the update wrote, so there only the pre-update version counts as proof.
 */
function isChangedSinceUpdate(
  workspace: Workspace,
  target: RecoveryTarget,
  backupDirRel: string,
): boolean {
  if (!workspace.exists(target.relPath)) {
    return false;
  }
  if (!workspace.stat(target.relPath).isFile()) {
    return true;
  }
  const current = workspace.readBytes(target.relPath);
  if (sha256Bytes(current) === target.newSha) {
    return false;
  }
  const backupFileRel = `${backupDirRel}/${target.relPath}`;
  return !(
    target.existedBefore &&
    workspace.exists(backupFileRel) &&
    workspace.readBytes(backupFileRel).equals(current)
  );
}

function readManifestUnlessCorrupt(workspace: Workspace, relPath: string): Manifest | null {
  try {
    return parseManifest(workspace.readText(relPath));
  } catch (err: unknown) {
    if (getErrorCode(err) === 'CORRUPT_MANIFEST') return null;
    throw err;
  }
}

/**
 * Refuse to recover a newer workspace, even if its manifest is otherwise too damaged to parse.
 */
function assertRecoverableVersion(workspace: Workspace): void {
  readManifestUnlessCorrupt(workspace, MANIFEST_FILE);
  let raw: unknown;
  try {
    raw = parseJsonUnknown(workspace.readText(MANIFEST_FILE));
  } catch {
    return;
  }
  if (isPlainObject(raw) && typeof raw.kitVersion === 'string') {
    assertCliNotOlder({ kitVersion: raw.kitVersion });
  }
}

/**
 * Point the baselines of rolled-back files at their restored versions in a manifest that recovery
 * keeps because it changed independently. Everything else in it stays, including unknown fields.
 */
function rollBackBaselines(
  workspace: Workspace,
  backupDirRel: string,
  rolledBack: readonly string[],
): void {
  const backupRel = `${backupDirRel}/${MANIFEST_FILE}`;
  const backup = workspace.exists(backupRel) ? readManifestUnlessCorrupt(workspace, backupRel) : null;
  if (!backup || !readManifestUnlessCorrupt(workspace, MANIFEST_FILE)) return;

  // The check above passed, so this has the manifest's shape. `parseManifest` would drop unknown fields.
  const current = parseJsonUnknown(workspace.readText(MANIFEST_FILE)) as Manifest;
  const before = JSON.stringify(current);
  for (const relPath of rolledBack) {
    const entry = backup.managed[relPath];
    if (entry) {
      current.managed[relPath] = { ...current.managed[relPath], ...entry };
    } else {
      delete current.managed[relPath];
    }
  }
  if (JSON.stringify(current) !== before) {
    workspace.writeManifest(current);
  }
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

  assertRecoverableVersion(workspace);

  const opId = journal.opId;
  const { backupDirSafe, backupDirRel } = resolveValidatedBackupDir(workspace, journal.backupDir);
  const targets = parseRecoveryTargets(workspace, journal, backupDirSafe, backupDirRel);

  for (const target of targets) {
    workspace.resolveSafe(target.relPath);
    if (workspace.isSymlink(target.relPath)) {
      throw new SilibotError(
        'SYMLINK_FORBIDDEN',
        `Refusing to recover symlink path '${target.relPath}'.`,
      );
    }
  }
  const kept = targets
    .filter((target) => isChangedSinceUpdate(workspace, target, backupDirRel))
    .map((target) => target.relPath);
  const recoverable = targets.filter((target) => !kept.includes(target.relPath));

  if (dryRun) {
    return {
      kind: 'dry-run',
      opId,
      backupDirRel,
      targets: recoverable,
      kept,
    };
  }

  const restored: string[] = [];
  const removed: string[] = [];

  for (const target of recoverable) {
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
        if (!workspace.exists(target.relPath)) {
          workspace.writeAtomic(target.relPath, buf, { mode: workspace.stat(backupFileRel).mode & 0o777 });
        } else if (!workspace.readBytes(target.relPath).equals(buf)) {
          workspace.writeAtomic(target.relPath, buf);
        }
        restored.push(target.relPath);
      }
    } else if (workspace.exists(target.relPath) && workspace.removeFile(target.relPath)) {
      removed.push(target.relPath);
    }
  }

  if (kept.some((relPath) => relPath === MANIFEST_FILE)) {
    rollBackBaselines(workspace, backupDirRel, [...restored, ...removed]);
  }

  workspace.removeFile(UPDATE_JOURNAL_REL);

  return {
    kind: 'recovered',
    opId,
    backupDirRel,
    restored,
    removed,
    kept,
  };
}
