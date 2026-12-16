import fs from 'node:fs';
import path from 'node:path';
import {
  BOT_ID_REGEX,
  BOT_REQUIRED_SUBDIRS,
  MANIFEST_FILE,
  SilibotError,
  WINDOWS_RESERVED_NAMES,
  getErrorMessage,
} from './constants.js';
import { isPlainObject } from './manifest.js';
import { getBlankBotDir, readManagedTemplate } from './templates.js';
import { applyPlaceholders, normalizeText, parseJsonUnknown } from './text.js';
import type {
  AddBotOptions,
  AddBotResult,
  BotId,
  BotIdValidationResult,
  BotJson,
  Manifest,
} from './types.js';
import { Workspace, existsPath, isSymlinkPath } from './workspace.js';

export { BOT_ID_REGEX, WINDOWS_RESERVED_NAMES };

export const RESERVED_BOT_IDS: ReadonlySet<string> = new Set([
  'blank',
  'shared',
  'main',
  'root',
  'all',
]);

const CLONE_SKIP_NAMES: ReadonlySet<string> = new Set([
  'AGENTS.md',
  'bot.json',
  'MEMORY.md',
  'STATUS.md',
  'memory',
  'data',
  '.env',
  '.env.local',
  'browser-profile',
  '.git',
  '__pycache__',
  '.DS_Store',
]);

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
  if (RESERVED_BOT_IDS.has(lower)) {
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
  { overwrite = false }: { overwrite?: boolean } = {},
): string | null {
  const srcPath = path.join(blankDir, filename);
  const destRel = `${botRelDir}/${filename}`;
  if (!existsPath(srcPath)) return null;
  if (!overwrite && workspace.exists(destRel)) return null;
  const raw = fs.readFileSync(srcPath, 'utf8');
  const rendered = normalizeText(applyPlaceholders(raw, replacements));
  workspace.writeAtomic(destRel, rendered);
  return destRel;
}

/**
 * Create and register a new sub-bot under `bots/<botId>/` from a blank scaffold or clone source.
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
      `Refusing to adopt or overwrite existing untracked directory: ${botRelDir}`,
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

  workspace.ensureDir(botRelDir);

  const subAgents = readManagedTemplate('managed/sub.AGENTS.md');
  const managedAgentsRel = `${botRelDir}/AGENTS.md`;
  workspace.writeAtomic(managedAgentsRel, subAgents.content);
  manifest.managed[managedAgentsRel] = {
    template: 'managed/sub.AGENTS.md',
    baseSha256: subAgents.sha256,
  };

  const createdFiles: string[] = [managedAgentsRel];
  let botJsonObj: BotJson;

  if (cloneId !== null && sourceBotAbsDir !== null) {
    const finalDesc =
      description ||
      (sourceBotJson?.description ? sourceBotJson.description : `Cloned from ${cloneId}`);
    const replacements = { BOT_ID: botId, BOT_DESCRIPTION: finalDesc };

    const copyRes = workspace.copyTree(sourceBotAbsDir, botRelDir, {
      skipNames: CLONE_SKIP_NAMES,
      jailSrcToRoot: true,
    });
    createdFiles.push(...copyRes.created);

    for (const freshFile of ['MEMORY.md', 'STATUS.md']) {
      const written = writeBlankTemplateFile(workspace, blankDir, botRelDir, freshFile, replacements, {
        overwrite: true,
      });
      if (written) createdFiles.push(written);
    }
    for (const fallbackFile of ['BOT.md', '.env.example']) {
      const written = writeBlankTemplateFile(workspace, blankDir, botRelDir, fallbackFile, replacements, {
        overwrite: false,
      });
      if (written) createdFiles.push(written);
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

    const copyRes = workspace.copyTree(blankDir, botRelDir, {
      skipNames: ['AGENTS.md', 'bot.json'],
      replacements,
    });
    createdFiles.push(...copyRes.created);

    botJsonObj = {
      id: botId,
      description: finalDesc,
      requiredEnv: templateBotJson?.requiredEnv ?? [],
    };
  }

  const botJsonRel = `${botRelDir}/bot.json`;
  workspace.writeAtomic(botJsonRel, `${JSON.stringify(botJsonObj, null, 2)}\n`);
  createdFiles.push(botJsonRel);

  for (const subDir of BOT_REQUIRED_SUBDIRS) {
    workspace.ensureDir(`${botRelDir}/${subDir}`);
  }

  manifest.bots[botId] = {
    createdAt: new Date().toISOString(),
    ...(cloneId !== null ? { clonedFrom: cloneId } : {}),
  };

  return {
    botId,
    botDir: workspace.resolveSafe(botRelDir),
    mode,
    managedAgentsRel,
    createdFiles,
  };
}
