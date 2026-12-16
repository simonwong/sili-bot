import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseBotJson } from './bots.js';
import {
  BACKUP_SNAPSHOT_WARN_COUNT,
  CLI_BIN,
  CLAUDE_CONFLICT_FILES,
  DAILY_LOG_WARN_COUNT,
  DOCTOR_REQUIRED_DIRS,
  HARD_AGENTS_ERROR_BYTES,
  MEMORY_MAX_BYTES,
  MEMORY_MAX_LINES,
  ROOT_AGENTS_MAX_BYTES,
  SENSITIVE_TRACKED_PATTERNS,
  SUB_AGENTS_MAX_BYTES,
  TIER1_MANAGED_FILES,
  USER_MD_MAX_WORDS,
  getErrorCode,
  getErrorMessage,
  getKitVersion,
} from './constants.js';
import { inspectManagedBlock } from './gitignore.js';
import { readGitignoreBlock } from './templates.js';
import { countLines, countWords, utf8ByteLength } from './text.js';
import type {
  DoctorCheck,
  DoctorReport,
  DoctorSeverity,
  DoctorSummary,
  GitAdapter,
  Manifest,
} from './types.js';
import { Workspace, existsPath, isSymlinkPath, toPosixRel } from './workspace.js';

const NESTED_GIT_SKIP_DIRS: ReadonlySet<string> = new Set([
  'node_modules',
  'browser-profile',
  '__pycache__',
]);
const NESTED_GIT_MAX_DEPTH = 4;
const BOT_METADATA_FILES: readonly string[] = ['bot.json', 'BOT.md', 'STATUS.md'];

type AddCheckFn = (
  id: string,
  severity: DoctorSeverity,
  message: string,
  extra?: { fixed?: boolean; path?: string; hint?: string },
) => void;

interface ClaudeConflictMatch {
  filePath: string;
  isAncestor: boolean;
}

function findNestedGitEntries(rootDir: string): string[] {
  const botsDir = path.join(rootDir, 'bots');
  if (!existsPath(botsDir) || isSymlinkPath(botsDir)) return [];
  try {
    if (!fs.statSync(botsDir).isDirectory()) return [];
  } catch {
    return [];
  }

  const found: string[] = [];
  function walk(dir: string, depth: number): void {
    if (depth > NESTED_GIT_MAX_DEPTH) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.name === '.git') {
        found.push(toPosixRel(rootDir, full));
        continue;
      }
      if (NESTED_GIT_SKIP_DIRS.has(entry.name)) continue;
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        walk(full, depth + 1);
      }
    }
  }

  walk(botsDir, 0);
  return found.sort();
}

function findClaudeConflictFiles(
  rootDir: string,
  botDirsOnDisk: readonly string[],
  homeDir: string,
): ClaudeConflictMatch[] {
  const matches: ClaudeConflictMatch[] = [];
  const seen = new Set<string>();

  function checkDir(dir: string, labelPrefix: string, isAncestor: boolean): void {
    for (const rel of CLAUDE_CONFLICT_FILES) {
      const full = path.join(dir, rel);
      const normKey = path.resolve(full);
      if (seen.has(normKey)) continue;
      seen.add(normKey);
      if (existsPath(full)) {
        matches.push({
          filePath: isAncestor ? normKey : labelPrefix ? `${labelPrefix}/${rel}` : rel,
          isAncestor,
        });
      }
    }
  }

  const resolvedRoot = path.resolve(rootDir);
  const resolvedHome = path.resolve(homeDir);
  let realHome = resolvedHome;
  try {
    realHome = fs.realpathSync(resolvedHome);
  } catch {
    // Keep resolvedHome when homeDir does not exist on disk.
  }

  checkDir(resolvedRoot, '', false);

  // Walk up from workspace root, stopping before homeDir and filesystem root.
  let cur = resolvedRoot;
  while (true) {
    if (cur === resolvedHome || cur === realHome) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    if (parent === resolvedHome || parent === realHome) break;
    if (path.dirname(parent) === parent) break;
    cur = parent;
    checkDir(cur, '', true);
  }

  for (const botName of botDirsOnDisk) {
    const botDir = path.join(resolvedRoot, 'bots', botName);
    if (!isSymlinkPath(botDir) && existsPath(botDir)) {
      checkDir(botDir, `bots/${botName}`, false);
    }
  }

  return matches;
}

function checkManifest(manifest: Manifest, addCheck: AddCheckFn): void {
  addCheck(
    'manifest',
    'ok',
    `Manifest valid (schema v${manifest.schemaVersion}, kit v${manifest.kitVersion}, ${Object.keys(manifest.managed).length} managed, ${Object.keys(manifest.bots).length} bots).`,
  );
}

function checkGitHygiene(workspace: Workspace, git: GitAdapter, addCheck: AddCheckFn): boolean {
  const hasRootGit = git.hasGitDir();
  if (!hasRootGit) {
    addCheck('git-root', 'warn', 'No .git directory at instance root.', {
      hint: 'Run `git init` at the instance root and keep your remote repository Private.',
    });
  } else {
    addCheck('git-root', 'ok', 'Git root present at instance root.');
  }

  const nestedGitEntries = findNestedGitEntries(workspace.rootDir);
  if (nestedGitEntries.length > 0) {
    for (const rel of nestedGitEntries) {
      addCheck(
        'nested-git',
        'error',
        `Nested Git repository detected at '${rel}' — breaks upward AGENTS.md inheritance in Codex and Antigravity.`,
        {
          path: rel,
          hint: `Remove '${rel}' so the entire workspace shares the single root .git repository.`,
        },
      );
    }
  } else {
    addCheck('nested-git', 'ok', 'No nested .git directories found under bots/.');
  }

  return hasRootGit;
}

function checkCrossHostConflicts(
  workspace: Workspace,
  botDirsOnDisk: readonly string[],
  homeDir: string,
  addCheck: AddCheckFn,
): void {
  const claudeConflicts = findClaudeConflictFiles(workspace.rootDir, botDirsOnDisk, homeDir);
  if (claudeConflicts.length > 0) {
    for (const item of claudeConflicts) {
      const scope = item.isAncestor ? 'Ancestor' : 'Workspace';
      addCheck(
        'claude-conflict',
        'warn',
        `${scope} Claude rule file detected at '${item.filePath}' — Claude Code >= v2.1.277 only falls back to AGENTS.md when no CLAUDE.md / .claude/CLAUDE.md / CLAUDE.local.md overrides it.`,
        { path: item.filePath },
      );
    }
  } else {
    addCheck('claude-conflict', 'ok', 'No conflicting CLAUDE.md / CLAUDE.local.md files detected.');
  }

  const overrideFiles: string[] = [];
  if (workspace.exists('AGENTS.override.md')) {
    overrideFiles.push('AGENTS.override.md');
  }
  for (const botName of botDirsOnDisk) {
    const rel = `bots/${botName}/AGENTS.override.md`;
    if (workspace.exists(rel)) {
      overrideFiles.push(rel);
    }
  }
  if (overrideFiles.length > 0) {
    for (const rel of overrideFiles) {
      addCheck(
        'agents-override',
        'warn',
        `Found '${rel}' — Codex AGENTS.override.md shadows framework-managed AGENTS.md.`,
        { path: rel },
      );
    }
  } else {
    addCheck('agents-override', 'ok', 'No AGENTS.override.md override files found.');
  }
}

function getSortedSubBotIds(manifest: Manifest, botDirsOnDisk: readonly string[]): string[] {
  return [...new Set([...Object.keys(manifest.bots), ...botDirsOnDisk])].sort();
}

function readRegularTextIfPresent(workspace: Workspace, relPath: string): string | null {
  if (!workspace.exists(relPath) || workspace.isSymlink(relPath)) {
    return null;
  }
  let stat: fs.Stats;
  try {
    stat = workspace.stat(relPath);
  } catch {
    return null;
  }
  if (!stat.isFile()) {
    return null;
  }
  try {
    return workspace.readText(relPath);
  } catch {
    return null;
  }
}

function listDirEntriesIfPresent(workspace: Workspace, relDir: string): fs.Dirent[] | null {
  if (!workspace.exists(relDir) || workspace.isSymlink(relDir)) {
    return null;
  }
  try {
    const safeDir = workspace.resolveSafe(relDir);
    if (!workspace.stat(relDir).isDirectory()) {
      return null;
    }
    return fs.readdirSync(safeDir, { withFileTypes: true });
  } catch {
    return null;
  }
}

function checkFileByteBudget(
  workspace: Workspace,
  relPath: string,
  maxBytes: number,
  addCheck: AddCheckFn,
): void {
  const content = readRegularTextIfPresent(workspace, relPath);
  if (content === null) {
    return;
  }

  const bytes = utf8ByteLength(content);
  if (bytes > HARD_AGENTS_ERROR_BYTES) {
    addCheck(
      'byte-budget',
      'error',
      `${relPath} is ${bytes} UTF-8 bytes (exceeds hard limit ${HARD_AGENTS_ERROR_BYTES} bytes; budget <= ${maxBytes}).`,
      { path: relPath },
    );
  } else if (bytes > maxBytes) {
    addCheck(
      'byte-budget',
      'warn',
      `${relPath} is ${bytes} UTF-8 bytes (exceeds recommended budget ${maxBytes} bytes).`,
      { path: relPath },
    );
  } else {
    addCheck(
      'byte-budget',
      'ok',
      `${relPath} byte budget OK (${bytes}/${maxBytes} bytes).`,
      { path: relPath },
    );
  }
}

function checkByteBudgets(
  workspace: Workspace,
  manifest: Manifest,
  botDirsOnDisk: readonly string[],
  addCheck: AddCheckFn,
): void {
  checkFileByteBudget(workspace, 'AGENTS.md', ROOT_AGENTS_MAX_BYTES, addCheck);

  for (const botName of getSortedSubBotIds(manifest, botDirsOnDisk)) {
    checkFileByteBudget(workspace, `bots/${botName}/AGENTS.md`, SUB_AGENTS_MAX_BYTES, addCheck);
  }
}

function checkManagedFilesAndBots(
  workspace: Workspace,
  manifest: Manifest,
  addCheck: AddCheckFn,
): void {
  let managedIssues = 0;

  for (const [relPath, meta] of Object.entries(manifest.managed)) {
    if (workspace.isSymlink(relPath)) {
      managedIssues += 1;
      addCheck('managed-files', 'error', `Managed file '${relPath}' is a symlink (forbidden for safety).`, {
        path: relPath,
      });
      continue;
    }
    try {
      workspace.resolveSafe(relPath);
    } catch (err: unknown) {
      managedIssues += 1;
      const msg =
        getErrorCode(err) === 'SYMLINK_FORBIDDEN'
          ? `Managed file '${relPath}' is a symlink (forbidden for safety).`
          : `Unsafe managed path '${relPath}': ${getErrorMessage(err)}`;
      addCheck('managed-files', 'error', msg, { path: relPath });
      continue;
    }

    if (!workspace.exists(relPath)) {
      managedIssues += 1;
      addCheck('managed-files', 'warn', `Managed file '${relPath}' is missing.`, {
        path: relPath,
        hint: `Run '${CLI_BIN} update --restore-missing' to restore.`,
      });
      continue;
    }
    if (!workspace.stat(relPath).isFile()) {
      managedIssues += 1;
      addCheck('managed-files', 'error', `Managed path '${relPath}' is not a regular file.`, {
        path: relPath,
      });
      continue;
    }

    const localSha = workspace.sha256(relPath);
    if (typeof meta.baseSha256 === 'string' && localSha !== meta.baseSha256) {
      managedIssues += 1;
      addCheck(
        'managed-files',
        'warn',
        `Managed file '${relPath}' has local modifications differing from manifest baseline.`,
        {
          path: relPath,
          hint: `Run '${CLI_BIN} update --check' to inspect differences.`,
        },
      );
    }
  }

  for (const spec of TIER1_MANAGED_FILES) {
    if (Object.prototype.hasOwnProperty.call(manifest.managed, spec.relPath)) {
      continue;
    }
    managedIssues += 1;
    if (workspace.exists(spec.relPath)) {
      addCheck(
        'managed-files',
        'warn',
        `'${spec.relPath}' exists on disk but is not registered in manifest.managed.`,
        {
          path: spec.relPath,
          hint: `Review diffs and run '${CLI_BIN} update --accept ${spec.relPath}' to adopt it.`,
        },
      );
    } else {
      addCheck(
        'managed-files',
        'warn',
        `Managed file '${spec.relPath}' is not installed yet.`,
        {
          path: spec.relPath,
          hint: `Run '${CLI_BIN} update' to install newly added managed files.`,
        },
      );
    }
  }

  if (managedIssues === 0) {
    addCheck('managed-files', 'ok', 'All managed files present and match baseline hashes.');
  }

  for (const botName of workspace.listUnregisteredBotDirs(manifest)) {
    addCheck(
      'unregistered-bot',
      'warn',
      `Unregistered directory 'bots/${botName}' found on disk (not tracked in .silibot.json).`,
      { path: `bots/${botName}` },
    );
  }
}

function checkGitignore(workspace: Workspace, fix: boolean, addCheck: AddCheckFn): void {
  if (workspace.isSymlink('.gitignore')) {
    addCheck('gitignore', 'error', "'.gitignore' is a symlink (refusing to modify).", {
      path: '.gitignore',
    });
    return;
  }

  let existingGitignore = '';
  if (workspace.exists('.gitignore')) {
    let stat: fs.Stats;
    try {
      stat = workspace.stat('.gitignore');
    } catch (err: unknown) {
      addCheck('gitignore', 'error', `Unsafe .gitignore path: ${getErrorMessage(err)}`, {
        path: '.gitignore',
      });
      return;
    }
    if (!stat.isFile()) {
      addCheck('gitignore', 'error', "'.gitignore' is not a regular file.", {
        path: '.gitignore',
      });
      return;
    }
    existingGitignore = workspace.readText('.gitignore');
  }

  const blockStatus = inspectManagedBlock(existingGitignore);
  switch (blockStatus.kind) {
    case 'valid':
      addCheck('gitignore', 'ok', '.gitignore managed block is valid.', { path: '.gitignore' });
      return;
    case 'corrupt':
      addCheck(
        'gitignore',
        'error',
        `.gitignore has corrupt sili-bot managed markers: ${blockStatus.error}`,
        {
          path: '.gitignore',
          hint: 'Repair the # >>> sili-bot managed >>> / # <<< sili-bot managed <<< markers manually.',
        },
      );
      return;
    case 'missing':
      break;
    default: {
      const _exhaustive: never = blockStatus;
      void _exhaustive;
      return;
    }
  }

  if (!fix) {
    addCheck('gitignore', 'warn', '.gitignore is missing the sili-bot managed block.', {
      path: '.gitignore',
      hint: `Run '${CLI_BIN} doctor --fix' to append it safely.`,
    });
    return;
  }

  try {
    workspace.syncGitignore(readGitignoreBlock());
    addCheck('gitignore', 'ok', 'Appended sili-bot managed block to .gitignore.', {
      path: '.gitignore',
      fixed: true,
    });
  } catch (err: unknown) {
    addCheck('gitignore', 'error', `Failed to repair .gitignore: ${getErrorMessage(err)}`, {
      path: '.gitignore',
    });
  }
}

function checkRequiredDirs(workspace: Workspace, fix: boolean, addCheck: AddCheckFn): void {
  let missingDirIssues = 0;

  for (const relDir of DOCTOR_REQUIRED_DIRS) {
    if (workspace.isSymlink(relDir)) {
      missingDirIssues += 1;
      addCheck('required-dirs', 'error', `Required directory '${relDir}' is a symlink.`, {
        path: relDir,
      });
      continue;
    }

    try {
      workspace.resolveSafe(relDir);
    } catch (err: unknown) {
      missingDirIssues += 1;
      addCheck('required-dirs', 'error', `Unsafe required directory '${relDir}': ${getErrorMessage(err)}`, {
        path: relDir,
      });
      continue;
    }

    if (!workspace.exists(relDir)) {
      missingDirIssues += 1;
      if (fix) {
        workspace.ensureDir(relDir);
        addCheck('required-dirs', 'ok', `Created missing directory '${relDir}'.`, {
          path: relDir,
          fixed: true,
        });
      } else {
        addCheck('required-dirs', 'warn', `Missing required directory '${relDir}'.`, {
          path: relDir,
          hint: `Run '${CLI_BIN} doctor --fix' to create it.`,
        });
      }
    } else if (!workspace.stat(relDir).isDirectory()) {
      missingDirIssues += 1;
      addCheck('required-dirs', 'error', `Expected directory at '${relDir}', found a file.`, {
        path: relDir,
      });
    }
  }

  if (missingDirIssues === 0) {
    addCheck('required-dirs', 'ok', 'All required workspace directories exist.');
  }
}

function checkSensitiveTracked(git: GitAdapter, hasRootGit: boolean, addCheck: AddCheckFn): void {
  if (!hasRootGit) return;

  const trackedRes = git.listTrackedFiles();
  if (!trackedRes.ok) {
    addCheck(
      'sensitive-tracked',
      'warn',
      "Could not run 'git ls-files' to inspect tracked files for sensitive leaks.",
    );
    return;
  }

  const leakedPaths: string[] = [];
  for (const relPath of trackedRes.files) {
    const posix = relPath.replace(/\\/g, '/');
    if (SENSITIVE_TRACKED_PATTERNS.some((pattern) => pattern.test(posix))) {
      leakedPaths.push(posix);
    }
  }

  if (leakedPaths.length > 0) {
    for (const leaked of leakedPaths) {
      // NEVER read or print file contents! Only report the file path.
      addCheck('sensitive-tracked', 'error', `Sensitive file is tracked by Git: '${leaked}'.`, {
        path: leaked,
        hint: `Untrack it with 'git rm --cached ${leaked}' and rotate any exposed credentials.`,
      });
    }
  } else {
    addCheck('sensitive-tracked', 'ok', 'No sensitive files tracked by Git.');
  }
}

function checkBotMetadata(workspace: Workspace, manifest: Manifest, addCheck: AddCheckFn): void {
  for (const botId of Object.keys(manifest.bots).sort()) {
    const botRelDir = `bots/${botId}`;
    if (workspace.isSymlink(botRelDir)) {
      addCheck('bot-metadata', 'error', `Bot directory '${botRelDir}' is a symlink.`, {
        path: botRelDir,
      });
      continue;
    }

    let isDir = false;
    if (workspace.exists(botRelDir)) {
      try {
        isDir = workspace.stat(botRelDir).isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (!isDir) {
      addCheck(
        'bot-metadata',
        'warn',
        `Registered bot '${botId}' directory '${botRelDir}' is missing.`,
        { path: botRelDir },
      );
      continue;
    }

    const missingMeta: string[] = [];
    for (const reqFile of BOT_METADATA_FILES) {
      const fileRel = `${botRelDir}/${reqFile}`;
      if (!workspace.exists(fileRel) || workspace.isSymlink(fileRel)) {
        missingMeta.push(reqFile);
        continue;
      }
      try {
        if (!workspace.stat(fileRel).isFile()) {
          missingMeta.push(reqFile);
        }
      } catch {
        missingMeta.push(reqFile);
      }
    }

    let invalidBotJson: string | null = null;
    if (!missingMeta.includes('bot.json')) {
      try {
        const parsed = parseBotJson(workspace.readText(`${botRelDir}/bot.json`), botId);
        if (!parsed.ok) {
          invalidBotJson = parsed.error;
        }
      } catch (err: unknown) {
        invalidBotJson = `bot.json could not be read (${getErrorMessage(err)})`;
      }
    }

    if (missingMeta.length > 0 || invalidBotJson) {
      const parts: string[] = [];
      if (missingMeta.length > 0) parts.push(`missing ${missingMeta.join(', ')}`);
      if (invalidBotJson) parts.push(invalidBotJson);
      addCheck('bot-metadata', 'warn', `Bot '${botId}' metadata issue: ${parts.join('; ')}.`, {
        path: botRelDir,
      });
    } else {
      addCheck(
        'bot-metadata',
        'ok',
        `Bot '${botId}' metadata (bot.json, BOT.md, STATUS.md) OK.`,
        { path: botRelDir },
      );
    }
  }
}

function checkMemoryBudgets(
  workspace: Workspace,
  manifest: Manifest,
  botDirsOnDisk: readonly string[],
  addCheck: AddCheckFn,
): void {
  const candidates = [
    'MEMORY.md',
    ...getSortedSubBotIds(manifest, botDirsOnDisk).map((botId) => `bots/${botId}/MEMORY.md`),
  ];

  let warnings = 0;
  for (const relPath of candidates) {
    const content = readRegularTextIfPresent(workspace, relPath);
    if (content === null) {
      continue;
    }
    const lines = countLines(content);
    const bytes = utf8ByteLength(content);
    if (lines > MEMORY_MAX_LINES || bytes > MEMORY_MAX_BYTES) {
      warnings += 1;
      addCheck(
        'memory-budget',
        'warn',
        `${relPath} exceeds bounded memory budget (${lines}/${MEMORY_MAX_LINES} lines, ${bytes}/${MEMORY_MAX_BYTES} UTF-8 bytes).`,
        {
          path: relPath,
          hint: 'Condense MEMORY.md, keep ## Lessons at the top, and move details into memory/topics/.',
        },
      );
    }
  }

  if (warnings === 0) {
    addCheck(
      'memory-budget',
      'ok',
      `All MEMORY.md files are within budget (<= ${MEMORY_MAX_LINES} lines, <= ${MEMORY_MAX_BYTES} bytes).`,
    );
  }
}

function checkUserBudget(workspace: Workspace, addCheck: AddCheckFn): void {
  const content = readRegularTextIfPresent(workspace, 'USER.md');
  if (content === null) {
    return;
  }

  const words = countWords(content);
  if (words > USER_MD_MAX_WORDS) {
    addCheck(
      'user-budget',
      'warn',
      `USER.md has ${words} words (exceeds recommended ${USER_MD_MAX_WORDS}-word budget).`,
      {
        path: 'USER.md',
        hint: 'Trim stale context from USER.md or move project details into shared/ or memory/topics/.',
      },
    );
  } else {
    addCheck(
      'user-budget',
      'ok',
      `USER.md word budget OK (${words}/${USER_MD_MAX_WORDS} words).`,
      { path: 'USER.md' },
    );
  }
}

function checkDailyArchives(
  workspace: Workspace,
  manifest: Manifest,
  botDirsOnDisk: readonly string[],
  addCheck: AddCheckFn,
): void {
  const dirs = [
    'memory/daily',
    ...getSortedSubBotIds(manifest, botDirsOnDisk).map((botId) => `bots/${botId}/memory/daily`),
  ];

  let warnings = 0;
  for (const relDir of dirs) {
    const entries = listDirEntriesIfPresent(workspace, relDir);
    if (!entries) {
      continue;
    }
    const logCount = entries.filter(
      (entry) =>
        !entry.name.startsWith('.') &&
        entry.name.endsWith('.md') &&
        !entry.isSymbolicLink() &&
        entry.isFile(),
    ).length;

    if (logCount > DAILY_LOG_WARN_COUNT) {
      warnings += 1;
      addCheck(
        'daily-archive',
        'warn',
        `${relDir} has ${logCount} daily markdown logs (exceeds recommended ${DAILY_LOG_WARN_COUNT}).`,
        {
          path: relDir,
          hint: 'Distill durable facts into memory/topics/ or MEMORY.md, then archive or prune older daily logs.',
        },
      );
    }
  }

  if (warnings === 0) {
    addCheck(
      'daily-archive',
      'ok',
      `All memory/daily directories are within threshold (<= ${DAILY_LOG_WARN_COUNT} logs).`,
    );
  }
}

function checkBackupBloat(workspace: Workspace, addCheck: AddCheckFn): void {
  const backupsRel = '.silibot/backups';
  const entries = listDirEntriesIfPresent(workspace, backupsRel);
  if (!entries) {
    addCheck('backup-bloat', 'ok', 'No .silibot/backups/ snapshots accumulated.');
    return;
  }

  const snapshotCount = entries.filter(
    (entry) => !entry.name.startsWith('.') && !entry.isSymbolicLink() && entry.isDirectory(),
  ).length;

  if (snapshotCount > BACKUP_SNAPSHOT_WARN_COUNT) {
    addCheck(
      'backup-bloat',
      'warn',
      `.silibot/backups/ has ${snapshotCount} update backup snapshots (exceeds ${BACKUP_SNAPSHOT_WARN_COUNT}).`,
      {
        path: backupsRel,
        hint: 'Remove older backup folders in .silibot/backups/ while keeping the newest 3 to 5 snapshots.',
      },
    );
  } else {
    addCheck(
      'backup-bloat',
      'ok',
      `.silibot/backups/ snapshot count OK (${snapshotCount}/${BACKUP_SNAPSHOT_WARN_COUNT}).`,
      { path: backupsRel },
    );
  }
}

/**
 * Run all workspace health diagnostics (optionally auto-fixing safe `.gitignore` and dir gaps).
 */
export function runDiagnostics(
  workspace: Workspace,
  manifest: Manifest,
  git: GitAdapter,
  { fix = false, homeDir = os.homedir() }: { fix?: boolean; homeDir?: string } = {},
): DoctorReport {
  const checks: DoctorCheck[] = [];
  const addCheck: AddCheckFn = (id, severity, message, extra = {}) => {
    const check: DoctorCheck = {
      id,
      severity,
      fixed: Boolean(extra.fixed),
      message,
    };
    if (extra.path !== undefined && extra.path !== '') {
      check.path = extra.path;
    }
    if (extra.hint !== undefined && extra.hint !== '') {
      check.hint = extra.hint;
    }
    checks.push(check);
  };

  const botDirsOnDisk = workspace.listBotDirs();

  checkManifest(manifest, addCheck);
  const hasRootGit = checkGitHygiene(workspace, git, addCheck);
  checkCrossHostConflicts(workspace, botDirsOnDisk, homeDir, addCheck);
  checkByteBudgets(workspace, manifest, botDirsOnDisk, addCheck);
  checkManagedFilesAndBots(workspace, manifest, addCheck);
  checkGitignore(workspace, fix, addCheck);
  checkRequiredDirs(workspace, fix, addCheck);
  checkSensitiveTracked(git, hasRootGit, addCheck);
  checkBotMetadata(workspace, manifest, addCheck);
  checkMemoryBudgets(workspace, manifest, botDirsOnDisk, addCheck);
  checkUserBudget(workspace, addCheck);
  checkDailyArchives(workspace, manifest, botDirsOnDisk, addCheck);
  checkBackupBloat(workspace, addCheck);

  const summary: DoctorSummary = { ok: 0, warn: 0, error: 0, fixed: 0 };
  for (const check of checks) {
    if (check.fixed) summary.fixed += 1;
    switch (check.severity) {
      case 'error':
        summary.error += 1;
        break;
      case 'warn':
        summary.warn += 1;
        break;
      case 'ok':
        summary.ok += 1;
        break;
      default: {
        const _exhaustive: never = check.severity;
        void _exhaustive;
      }
    }
  }

  return {
    ok: summary.error === 0,
    rootDir: workspace.rootDir,
    kitVersion: getKitVersion(),
    summary,
    checks,
  };
}
