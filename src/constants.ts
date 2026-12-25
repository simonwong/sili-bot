import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SilibotErrorCode, TemplateFileSpec } from './types.js';

export const KIT_NAME = 'sili-bot';
export const CLI_BIN = 'silibot';
export const DEFAULT_WORKSPACE_DIR = 'sili-bot';
export const SCHEMA_VERSION = 1;
export const MANIFEST_FILE = '.silibot.json';
export const INTERNAL_DIR = '.silibot';
export const UPDATE_JOURNAL_REL = '.silibot/tmp/in-progress.json';

export const GITIGNORE_START = '# >>> sili-bot managed >>>';
export const GITIGNORE_END = '# <<< sili-bot managed <<<';

export const BOT_ID_REGEX = /^[a-z][a-z0-9-]{0,47}$/;

export const WINDOWS_RESERVED_NAMES: ReadonlySet<string> = new Set([
  'con',
  'prn',
  'aux',
  'nul',
  'com1',
  'com2',
  'com3',
  'com4',
  'com5',
  'com6',
  'com7',
  'com8',
  'com9',
  'lpt1',
  'lpt2',
  'lpt3',
  'lpt4',
  'lpt5',
  'lpt6',
  'lpt7',
  'lpt8',
  'lpt9',
]);

export const ROOT_AGENTS_MAX_BYTES = 6144;
export const SUB_AGENTS_MAX_BYTES = 2048;
export const HARD_AGENTS_ERROR_BYTES = 24000;

export const MEMORY_MAX_LINES = 150;
export const MEMORY_MAX_BYTES = 4096;
export const USER_MD_MAX_WORDS = 1500;
export const BOT_MD_MAX_BYTES = 16384;
export const DAILY_LOG_WARN_COUNT = 60;
/** Bots read up to this many of the newest daily logs in full at startup. */
export const DAILY_LOG_STARTUP_COUNT = 2;
export const DAILY_LOG_MAX_BYTES = 16384;
export const BACKUP_SNAPSHOT_WARN_COUNT = 5;

export const ROOT_ENV_TEMPLATE = '.env.silibot.example';

export const BUILTIN_SKILL_NAMES: readonly string[] = [
  'silibot-add-bot',
  'silibot-doctor',
  'silibot-update',
];

export const BUILTIN_SKILL_DIRS: readonly string[] = [
  '.agents/skills',
  '.claude/skills',
];

export const BUILTIN_SKILL_SPECS: readonly TemplateFileSpec[] = BUILTIN_SKILL_DIRS.flatMap(
  (dir) =>
    BUILTIN_SKILL_NAMES.map((skillName) => ({
      relPath: `${dir}/${skillName}/SKILL.md`,
      template: `managed/skills/${skillName}/SKILL.md`,
    })),
);

export const CLAUDE_CONFLICT_FILES: readonly string[] = [
  'CLAUDE.md',
  '.claude/CLAUDE.md',
  'CLAUDE.local.md',
];

/**
 * Credential file names shared by clone exclusion and `doctor`. Keep `templates/managed/gitignore.block` in step.
 */
export const CREDENTIAL_PATH_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)\.env(?![^/]*\.(?:example|sample|template)$)(?:\.[^/]+)?$/i,
  /(?:^|\/)secrets(?:\/|$)/i,
  /(?:^|\/)(?:credentials|client[_-]secret|service[_-]account)(?![^/]*\.(?:example|sample|template)\.json$)[^/]*\.json$/i,
  /\.local\.json$/i,
  /(?:^|\/)(?:auth|token|cookies)\.json$/i,
  /(?:^|\/)id_(?:rsa|ecdsa|ed25519)$/i,
  /(?:^|\/)\.(?:npmrc|netrc|pypirc|pgpass|git-credentials)$/i,
  /(?:^|\/)\.(?:aws|docker|gnupg|kube|ssh)(?:\/|$)/i,
  /\.(?:pem|p12|pfx)$/i,
];

export const SENSITIVE_TRACKED_PATTERNS: readonly RegExp[] = [
  ...CREDENTIAL_PATH_PATTERNS,
  /^\.silibot\/backups(?:\/|$)/i,
  /^\.silibot\/tmp(?:\/|$)/i,
  /^\.silibot\/lock$/i,
  /\.db-wal$/i,
  /\.db-shm$/i,
  /\.sqlite-wal$/i,
  /\.sqlite-shm$/i,
  /(?:^|\/)browser-profile(?:\/|$)/i,
];

export const SUB_AGENTS_TEMPLATE = 'managed/sub.AGENTS.md';

export const TIER1_MANAGED_FILES: readonly TemplateFileSpec[] = [
  { relPath: 'AGENTS.md', template: 'managed/root.AGENTS.md' },
  { relPath: '.gitattributes', template: 'managed/gitattributes' },
  { relPath: ROOT_ENV_TEMPLATE, template: 'managed/env.silibot.example' },
  ...BUILTIN_SKILL_SPECS,
];

const TIER1_TEMPLATE_BY_PATH: ReadonlyMap<string, string> = new Map(
  TIER1_MANAGED_FILES.map((spec) => [spec.relPath, spec.template]),
);

/**
 * Return the template this kit ships for `relPath`, or `null` when the kit does not manage that path.
 */
export function shippedTemplateFor(relPath: string): string | null {
  if (/^bots\/[^/]+\/AGENTS\.md$/.test(relPath)) {
    return SUB_AGENTS_TEMPLATE;
  }
  return TIER1_TEMPLATE_BY_PATH.get(relPath) ?? null;
}

export const TIER2_SCAFFOLD_FILES: readonly TemplateFileSpec[] = [
  { relPath: 'BOT.md', template: 'scaffold/BOT.md' },
  { relPath: 'USER.md', template: 'scaffold/USER.md' },
  { relPath: 'TOOLS.md', template: 'scaffold/TOOLS.md' },
  { relPath: 'MEMORY.md', template: 'scaffold/MEMORY.md' },
  { relPath: 'shared/SITES.md', template: 'scaffold/shared/SITES.md' },
];

export const REQUIRED_WORKSPACE_DIRS: readonly string[] = [
  'memory/daily',
  'memory/topics',
  '.agents/skills',
  '.claude/skills',
  'bots',
  'shared/scripts',
];

export const DOCTOR_REQUIRED_DIRS: readonly string[] = [
  'memory/daily',
  'memory/topics',
  'shared',
  'bots',
];

export const BOT_REQUIRED_SUBDIRS: readonly string[] = [
  'memory/daily',
  'memory/topics',
  'data',
  'scripts',
  '.agents/skills',
  '.claude/skills',
];

export const PACKAGE_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
export const TEMPLATES_DIR = path.join(PACKAGE_ROOT, 'templates');

export class SilibotError extends Error {
  readonly code: SilibotErrorCode;

  constructor(code: SilibotErrorCode, message: string) {
    super(message);
    this.name = 'SilibotError';
    this.code = code;
  }
}

/**
 * Safely extract an error message from an unknown thrown value.
 */
export function getErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}

/**
 * Safely extract a string error `.code` property from an unknown thrown value.
 */
export function getErrorCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string') {
    return err.code;
  }
  return undefined;
}

let cachedVersion: string | null = null;

/**
 * Read and cache the `sili-bot` package version from `package.json`.
 */
export function getKitVersion(): string {
  if (cachedVersion !== null) {
    return cachedVersion;
  }
  const pkgPath = path.join(PACKAGE_ROOT, 'package.json');
  const raw = fs.readFileSync(pkgPath, 'utf8');
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null || !('version' in parsed)) {
    throw new Error('Invalid package.json: missing "version" field.');
  }
  cachedVersion = String(parsed.version);
  return cachedVersion;
}
