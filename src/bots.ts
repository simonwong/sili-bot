import fs from 'node:fs';
import path from 'node:path';
import {
  BOT_ID_REGEX,
  BOT_REQUIRED_SUBDIRS,
  CLI_BIN,
  CREDENTIAL_PATH_PATTERNS,
  INTERNAL_DIR,
  MANIFEST_FILE,
  SUB_AGENTS_TEMPLATE,
  SilibotError,
  WINDOWS_RESERVED_NAMES,
  getErrorMessage,
} from './constants.js';
import { isPlainObject, isSafeRelativeManifestKey } from './manifest.js';
import { getBlankBotDir, readGitignoreBlock, readManagedTemplate } from './templates.js';
import { applyPlaceholders, normalizeText, parseJsonUnknown } from './text.js';
import type {
  AddBotOptions,
  AddBotResult,
  ArchiveBotResult,
  BotId,
  BotIdValidationResult,
  BotJson,
  Manifest,
} from './types.js';
import { Workspace, existsPath, isSymlinkPath, makeOpId } from './workspace.js';

export { BOT_ID_REGEX, WINDOWS_RESERVED_NAMES };

export const RESERVED_BOT_IDS: ReadonlySet<string> = new Set([
  'blank',
  'shared',
  'main',
  'root',
  'all',
]);

/** Everything a clone may take from its source. Any other path stays behind, whatever it is called. */
const CLONE_INCLUDE_PATHS: readonly string[] = [
  'BOT.md',
  '.env.example',
  'scripts',
  '.agents/skills',
  '.claude/skills',
];

const CLONE_JUNK_NAMES: ReadonlySet<string> = new Set([
  '.git',
  '.DS_Store',
  'node_modules',
  '__pycache__',
  '.venv',
  'browser-profile',
]);

/** Paths every clone starts fresh on purpose, so leaving them behind is not worth reporting. */
const CLONE_FRESH_PATHS: ReadonlySet<string> = new Set([
  'AGENTS.md',
  'bot.json',
  'MEMORY.md',
  'STATUS.md',
  'memory',
  'data',
]);

const ARCHIVE_DIR_REL = `${INTERNAL_DIR}/archive`;

function isExcludedFromClone(relPath: string): boolean {
  const reachable = CLONE_INCLUDE_PATHS.some(
    (allowed) =>
      relPath === allowed || relPath.startsWith(`${allowed}/`) || allowed.startsWith(`${relPath}/`),
  );
  return (
    !reachable ||
    CLONE_JUNK_NAMES.has(path.posix.basename(relPath)) ||
    CREDENTIAL_PATH_PATTERNS.some((pattern) => pattern.test(relPath))
  );
}

/**
 * Validate a candidate bot identifier against format, path-safety, OS, and sili-bot reserved rules.
 */
export function validateBotId(id: unknown): BotIdValidationResult {
  if (typeof id !== 'string' || id.length === 0) {
    return { ok: false, error: 'Bot ID must be a non-empty string.' };
  }
  if (id.includes('..') || id.includes('/') || id.includes('\\')) {
    return {
      ok: false,
      error: `Invalid bot ID "${id}": path separators and ".." are not allowed.`,
    };
  }
  if (!BOT_ID_REGEX.test(id)) {
    return {
      ok: false,
      error: `Invalid bot ID "${id}": must start with a lowercase letter and contain 1-48 lowercase letters, digits, or hyphens.`,
    };
  }
  const lower = id.toLowerCase();
  if (WINDOWS_RESERVED_NAMES.has(lower)) {
    return { ok: false, error: `Invalid bot ID "${id}": reserved operating system device name.` };
  }
  // Names such as `constructor` would make the manifest unreadable.
  if (RESERVED_BOT_IDS.has(lower) || !isSafeRelativeManifestKey(id)) {
    return { ok: false, error: `Invalid bot ID "${id}": reserved sili-bot identifier.` };
  }
  return { ok: true };
}

/**
 * Verify that `id` is a valid branded `BotId`.
 */
export function isBotId(id: unknown): id is BotId {
  return validateBotId(id).ok;
}

/**
 * Parse and validate `bot.json` content at the boundary, optionally asserting `expectedId`.
 */
export function parseBotJson(
  rawText: string,
  expectedId?: string,
): { ok: true; data: BotJson } | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = parseJsonUnknown(rawText);
  } catch (err: unknown) {
    return { ok: false, error: `bot.json is invalid JSON (${getErrorMessage(err)})` };
  }

  if (!isPlainObject(parsed)) {
    return { ok: false, error: 'bot.json must be a JSON object' };
  }

  if (expectedId !== undefined && parsed.id !== expectedId) {
    return {
      ok: false,
      error: `bot.json id ('${String(parsed.id)}') does not match directory ('${expectedId}')`,
    };
  }

  if (typeof parsed.id !== 'string') {
    return { ok: false, error: 'bot.json must contain a string "id" field' };
  }

  const data: BotJson = { id: parsed.id };
  if (typeof parsed.description === 'string') {
    data.description = parsed.description;
  }
  if (typeof parsed.clonedFrom === 'string') {
    data.clonedFrom = parsed.clonedFrom;
  }
  if (Array.isArray(parsed.requiredEnv)) {
    data.requiredEnv = parsed.requiredEnv.filter((item): item is string => typeof item === 'string');
  }

  return { ok: true, data };
}

function readBotJsonAbs(filePath: string): BotJson | null {
  if (!existsPath(filePath) || isSymlinkPath(filePath)) return null;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return null;
    const res = parseBotJson(fs.readFileSync(filePath, 'utf8'));
    return res.ok ? res.data : null;
  } catch {
    return null;
  }
}

function readBotJsonWorkspace(workspace: Workspace, relPath: string): BotJson | null {
  if (!workspace.exists(relPath) || workspace.isSymlink(relPath)) return null;
  try {
    const res = parseBotJson(workspace.readText(relPath));
    return res.ok ? res.data : null;
  } catch {
    return null;
  }
}

function writeBlankTemplateFile(
  workspace: Workspace,
  blankDir: string,
  botRelDir: string,
  filename: string,
  replacements: Record<string, string>,
): string | null {
  const srcPath = path.join(blankDir, filename);
  const destRel = `${botRelDir}/${filename}`;
  if (!existsPath(srcPath)) return null;
  if (workspace.exists(destRel)) return null;
  const raw = fs.readFileSync(srcPath, 'utf8');
  const rendered = normalizeText(applyPlaceholders(raw, replacements));
  workspace.writeAtomic(destRel, rendered);
  return destRel;
}

/**
 * Move a bot directory and save the manifest that goes with it, moving it back if saving fails.
 * Refreshes `.gitignore` first: a workspace from an older version may lack rules that keep the
 * credentials of a new or archived bot out of Git.
 */
function moveDirAndWriteManifest(
  workspace: Workspace,
  manifest: Manifest,
  fromAbsDir: string,
  toAbsDir: string,
): boolean {
  const gitignoreRefreshed = workspace.syncGitignore(readGitignoreBlock()) !== 'skipped';
  fs.renameSync(fromAbsDir, toAbsDir);
  try {
    workspace.writeManifest(manifest);
  } catch (err: unknown) {
    fs.renameSync(toAbsDir, fromAbsDir);
    throw err;
  }
  return gitignoreRefreshed;
}

/**
 * Create a new sub-bot under `bots/<botId>/` from a blank scaffold or clone source, and register it
 * in `manifest` and on disk. On failure, neither the directory nor the registration remains.
 */
export function addBot(
  workspace: Workspace,
  manifest: Manifest,
  { botId, source = { kind: 'blank' }, description = '' }: AddBotOptions,
): AddBotResult {
  if (!isBotId(botId)) {
    const idCheck = validateBotId(botId);
    throw new SilibotError(
      'INVALID_BOT_ID',
      idCheck.ok ? `Invalid bot ID: '${String(botId)}'` : idCheck.error,
    );
  }

  if (Object.prototype.hasOwnProperty.call(manifest.bots, botId)) {
    throw new SilibotError(
      'BOT_EXISTS',
      `Bot '${botId}' is already registered in ${MANIFEST_FILE}.`,
    );
  }

  const botsRelDir = 'bots';
  const botRelDir = `bots/${botId}`;
  workspace.resolveSafe(botsRelDir);
  workspace.resolveSafe(botRelDir);

  if (workspace.exists(botsRelDir)) {
    const collision = workspace.hasCaseInsensitiveEntry(botsRelDir, botId);
    if (collision && collision !== botId) {
      throw new SilibotError(
        'CASE_COLLISION',
        `Bot ID '${botId}' collides (case-insensitively) with existing directory 'bots/${collision}'.`,
      );
    }
  }

  if (workspace.exists(botRelDir)) {
    throw new SilibotError(
      'UNTRACKED_DIR_EXISTS',
      `Refusing to adopt or overwrite existing untracked directory: ${botRelDir}. To move it aside, run '${CLI_BIN} archive ${botId}'.`,
    );
  }

  const blankDir = getBlankBotDir();
  const effectiveSource = source;
  const mode = effectiveSource.kind;

  let templateBotJson: BotJson | null = null;
  let cloneId: string | null = null;
  let sourceBotAbsDir: string | null = null;
  let sourceBotJson: BotJson | null = null;

  switch (effectiveSource.kind) {
    case 'clone': {
      cloneId = String(effectiveSource.sourceBotId ?? '').trim();
      if (
        !cloneId ||
        cloneId === '.' ||
        cloneId.includes('/') ||
        cloneId.includes('\\') ||
        cloneId.includes('..') ||
        cloneId.includes('\0')
      ) {
        throw new SilibotError(
          'CLONE_SOURCE_MISSING',
          `Invalid clone source bot ID: '${effectiveSource.sourceBotId}'`,
        );
      }
      const sourceBotRelDir = `bots/${cloneId}`;
      if (workspace.isSymlink(sourceBotRelDir) || !workspace.exists(sourceBotRelDir)) {
        throw new SilibotError(
          'CLONE_SOURCE_MISSING',
          `Clone source bot directory '${sourceBotRelDir}' does not exist.`,
        );
      }
      sourceBotAbsDir = workspace.resolveSafe(sourceBotRelDir);
      if (!workspace.stat(sourceBotRelDir).isDirectory()) {
        throw new SilibotError(
          'CLONE_SOURCE_MISSING',
          `Clone source bot directory '${sourceBotRelDir}' does not exist.`,
        );
      }
      sourceBotJson = readBotJsonWorkspace(workspace, `${sourceBotRelDir}/bot.json`);
      break;
    }
    case 'blank': {
      templateBotJson = readBotJsonAbs(path.join(blankDir, 'bot.json'));
      break;
    }
    default: {
      const _exhaustive: never = effectiveSource;
      return _exhaustive;
    }
  }

  // Build the bot in a staging directory so that a failure never leaves a half-made `bots/<id>`.
  const stageRelDir = `${INTERNAL_DIR}/tmp/new-bot-${makeOpId()}`;
  const stageAbsDir = workspace.ensureDir(stageRelDir);

  const subAgents = readManagedTemplate(SUB_AGENTS_TEMPLATE);
  const managedAgentsRel = `${botRelDir}/AGENTS.md`;
  const stagedFiles: string[] = [];
  let notCopied: string[] = [];
  let gitignoreRefreshed = false;

  try {
    workspace.writeAtomic(`${stageRelDir}/AGENTS.md`, subAgents.content);
    stagedFiles.push(`${stageRelDir}/AGENTS.md`);

    let botJsonObj: BotJson;
    if (cloneId !== null && sourceBotAbsDir !== null) {
      const finalDesc =
        description ||
        (sourceBotJson?.description ? sourceBotJson.description : `Cloned from ${cloneId}`);
      const replacements = { BOT_ID: botId, BOT_DESCRIPTION: finalDesc };

      const copyRes = workspace.copyTree(sourceBotAbsDir, stageRelDir, {
        exclude: isExcludedFromClone,
        jailSrcToRoot: true,
      });
      stagedFiles.push(...copyRes.created);
      notCopied = copyRes.excluded
        .filter(
          (rel) => !CLONE_FRESH_PATHS.has(rel) && !CLONE_JUNK_NAMES.has(path.posix.basename(rel)),
        )
        .sort();

      for (const filename of ['MEMORY.md', 'STATUS.md', 'BOT.md', '.env.example']) {
        const written = writeBlankTemplateFile(workspace, blankDir, stageRelDir, filename, replacements);
        if (written) stagedFiles.push(written);
      }

      botJsonObj = {
        id: botId,
        description: finalDesc,
        clonedFrom: cloneId,
        requiredEnv: sourceBotJson?.requiredEnv ?? [],
      };
    } else {
      const finalDesc = description || `${botId} bot`;
      const replacements = { BOT_ID: botId, BOT_DESCRIPTION: finalDesc };

      const copyRes = workspace.copyTree(blankDir, stageRelDir, {
        skipNames: ['AGENTS.md', 'bot.json'],
        replacements,
      });
      stagedFiles.push(...copyRes.created);

      botJsonObj = {
        id: botId,
        description: finalDesc,
        requiredEnv: templateBotJson?.requiredEnv ?? [],
      };
    }

    workspace.writeAtomic(`${stageRelDir}/bot.json`, `${JSON.stringify(botJsonObj, null, 2)}\n`);
    stagedFiles.push(`${stageRelDir}/bot.json`);

    for (const subDir of BOT_REQUIRED_SUBDIRS) {
      workspace.ensureDir(`${stageRelDir}/${subDir}`);
    }

    workspace.ensureDir(botsRelDir);
    manifest.managed[managedAgentsRel] = {
      template: SUB_AGENTS_TEMPLATE,
      baseSha256: subAgents.sha256,
    };
    manifest.bots[botId] = {
      createdAt: new Date().toISOString(),
      ...(cloneId !== null ? { clonedFrom: cloneId } : {}),
    };
    gitignoreRefreshed = moveDirAndWriteManifest(
      workspace,
      manifest,
      stageAbsDir,
      workspace.resolveSafe(botRelDir),
    );
  } catch (err: unknown) {
    delete manifest.managed[managedAgentsRel];
    delete manifest.bots[botId];
    fs.rmSync(stageAbsDir, { recursive: true, force: true });
    throw err;
  }

  return {
    botId,
    botDir: workspace.resolveSafe(botRelDir),
    mode,
    managedAgentsRel,
    createdFiles: stagedFiles.map((rel) => `${botRelDir}${rel.slice(stageRelDir.length)}`),
    notCopied,
    gitignoreRefreshed,
  };
}

/**
 * Move `bots/<botId>/` under `.silibot/archive/` and drop its manifest entries. Nothing is deleted.
 * Also cleans up the registration of a bot whose directory was already removed by hand.
 */
export function archiveBot(workspace: Workspace, manifest: Manifest, botId: string): ArchiveBotResult {
  if (!isSafeRelativeManifestKey(botId) || botId.includes('/') || botId.startsWith('.')) {
    throw new SilibotError('INVALID_BOT_ID', `Invalid bot ID: '${botId}'`);
  }

  const botRelDir = `bots/${botId}`;
  const registered = Object.prototype.hasOwnProperty.call(manifest.bots, botId);
  // Compare against real directory names: `exists` would match a wrong-case ID on macOS and Windows.
  // Unlike `listBotDirs`, this throws when `bots/` cannot be read, which does not mean the bot is gone.
  const onDisk =
    workspace.exists('bots') && fs.readdirSync(workspace.resolveSafe('bots')).includes(botId);
  if (!registered && !onDisk) {
    throw new SilibotError('BOT_NOT_FOUND', `No bot '${botId}' in ${MANIFEST_FILE} or on disk.`);
  }

  delete manifest.bots[botId];
  for (const relPath of Object.keys(manifest.managed)) {
    if (relPath.startsWith(`${botRelDir}/`)) {
      delete manifest.managed[relPath];
    }
  }

  if (!onDisk) {
    workspace.writeManifest(manifest);
    return { archiveDirRel: null, gitignoreRefreshed: false };
  }

  if (!workspace.stat(botRelDir).isDirectory()) {
    throw new SilibotError('ENOTDIR', `Refusing to archive '${botRelDir}': not a directory.`);
  }
  workspace.ensureDir(ARCHIVE_DIR_REL);
  const archiveDirRel = `${ARCHIVE_DIR_REL}/${botId}-${makeOpId()}`;
  const gitignoreRefreshed = moveDirAndWriteManifest(
    workspace,
    manifest,
    workspace.resolveSafe(botRelDir),
    workspace.resolveSafe(archiveDirRel),
  );
  return { archiveDirRel, gitignoreRefreshed };
}
