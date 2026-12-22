import {
  MANIFEST_FILE,
  SCHEMA_VERSION,
  SilibotError,
  getErrorMessage,
  getKitVersion,
} from './constants.js';
import { compareVersions, parseJsonUnknown } from './text.js';
import type {
  BotRegistryEntry,
  ManagedFileEntry,
  Manifest,
  SafeRelPath,
} from './types.js';

const UNSAFE_OBJECT_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Narrow an unknown value to a plain non-array JSON record.
 */
export function isPlainObject(val: unknown): val is Record<string, unknown> {
  if (val === null || typeof val !== 'object' || Array.isArray(val)) {
    return false;
  }
  // Check own-property keys rather than prototype lookup to handle JSON "__proto__" keys safely.
  return true;
}

/**
 * Validate that a manifest key is a safe relative POSIX path with no traversal, drive prefix, or prototype keys.
 */
export function isSafeRelativeManifestKey(key: unknown): key is SafeRelPath {
  if (typeof key !== 'string' || key.length === 0) {
    return false;
  }
  if (key.includes('\0') || key.includes('\\')) {
    return false;
  }
  if (key.startsWith('/') || /^[A-Za-z]:/.test(key)) {
    return false;
  }
  if (key.endsWith('/')) {
    return false;
  }
  const segments = key.split('/');
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..' || UNSAFE_OBJECT_KEYS.has(seg)) {
      return false;
    }
  }
  return true;
}

/**
 * Parse and validate a `.silibot.json` manifest JSON string at the boundary.
 */
export function parseManifest(rawText: unknown): Manifest {
  if (typeof rawText !== 'string') {
    throw new SilibotError('CORRUPT_MANIFEST', `Invalid ${MANIFEST_FILE}: manifest content must be a string.`);
  }

  let data: unknown;
  try {
    data = parseJsonUnknown(rawText);
  } catch (err: unknown) {
    throw new SilibotError(
      'CORRUPT_MANIFEST',
      `Invalid JSON in ${MANIFEST_FILE}: ${getErrorMessage(err)}`,
    );
  }

  if (!isPlainObject(data)) {
    throw new SilibotError('CORRUPT_MANIFEST', `Invalid ${MANIFEST_FILE}: root value must be a JSON object.`);
  }

  const schemaVersion = data.schemaVersion;
  if (typeof schemaVersion !== 'number' || !Number.isInteger(schemaVersion) || schemaVersion < 1) {
    throw new SilibotError(
      'CORRUPT_MANIFEST',
      `Invalid ${MANIFEST_FILE}: "schemaVersion" must be a positive integer.`,
    );
  }

  if (schemaVersion > SCHEMA_VERSION) {
    throw new SilibotError(
      'UNSUPPORTED_SCHEMA',
      `Unsupported ${MANIFEST_FILE} schemaVersion ${schemaVersion} (CLI supports up to ${SCHEMA_VERSION}). Refusing to downgrade a newer instance; please upgrade sili-bot.`,
    );
  }

  const kitVersion = data.kitVersion;
  if (typeof kitVersion !== 'string' || kitVersion.trim().length === 0) {
    throw new SilibotError(
      'CORRUPT_MANIFEST',
      `Invalid ${MANIFEST_FILE}: "kitVersion" must be a non-empty string.`,
    );
  }

  const rawManaged = data.managed;
  if (!isPlainObject(rawManaged)) {
    throw new SilibotError('CORRUPT_MANIFEST', `Invalid ${MANIFEST_FILE}: "managed" must be a JSON object.`);
  }

  const rawBots = data.bots;
  if (!isPlainObject(rawBots)) {
    throw new SilibotError('CORRUPT_MANIFEST', `Invalid ${MANIFEST_FILE}: "bots" must be a JSON object.`);
  }

  const managed: Record<string, ManagedFileEntry> = {};
  for (const [relPath, entry] of Object.entries(rawManaged)) {
    if (!isSafeRelativeManifestKey(relPath)) {
      throw new SilibotError('CORRUPT_MANIFEST', `Invalid ${MANIFEST_FILE}: unsafe managed path "${relPath}".`);
    }
    if (!isPlainObject(entry)) {
      throw new SilibotError(
        'CORRUPT_MANIFEST',
        `Invalid ${MANIFEST_FILE}: managed entry for "${relPath}" must be an object.`,
      );
    }
    managed[relPath] = { ...entry };
  }

  const bots: Record<string, BotRegistryEntry> = {};
  for (const [botId, botMeta] of Object.entries(rawBots)) {
    if (!isSafeRelativeManifestKey(botId) || botId.includes('/')) {
      throw new SilibotError('CORRUPT_MANIFEST', `Invalid ${MANIFEST_FILE}: unsafe bot key "${botId}".`);
    }
    if (!isPlainObject(botMeta)) {
      throw new SilibotError(
        'CORRUPT_MANIFEST',
        `Invalid ${MANIFEST_FILE}: bot entry for "${botId}" must be an object.`,
      );
    }
    bots[botId] = { ...botMeta };
  }

  return {
    schemaVersion,
    kitVersion,
    managed,
    bots,
  };
}

/**
 * Return why this CLI must not write to the instance, or `null` when it may.
 * An older CLI would silently replace newer managed files with older templates.
 */
export function describeNewerInstance(
  manifest: Pick<Manifest, 'kitVersion'>,
  cliVersion: string = getKitVersion(),
): string | null {
  const order = compareVersions(cliVersion, manifest.kitVersion);
  if (order === null || order >= 0) {
    return null;
  }
  return `This workspace was last updated by sili-bot v${manifest.kitVersion}, but this CLI is v${cliVersion}. Refusing to downgrade managed files; install sili-bot v${manifest.kitVersion} or later.`;
}

/**
 * Throw `NEWER_INSTANCE` when the instance was written by a newer kit than this CLI.
 */
export function assertCliNotOlder(manifest: Pick<Manifest, 'kitVersion'>): void {
  const reason = describeNewerInstance(manifest);
  if (reason) {
    throw new SilibotError('NEWER_INSTANCE', reason);
  }
}

/**
 * Serialize a manifest object with stable indentation and trailing newline.
 */
export function serializeManifest(manifest: Manifest): string {
  return JSON.stringify(manifest, null, 2) + '\n';
}

/**
 * Create an empty manifest object for the current schema and kit version.
 */
export function createEmptyManifest({ kitVersion = getKitVersion() }: { kitVersion?: string } = {}): Manifest {
  return {
    schemaVersion: SCHEMA_VERSION,
    kitVersion,
    managed: {},
    bots: {},
  };
}
