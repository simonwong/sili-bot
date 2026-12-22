import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CLI_BIN,
  INTERNAL_DIR,
  MANIFEST_FILE,
  SilibotError,
  UPDATE_JOURNAL_REL,
  getErrorCode,
  getErrorMessage,
} from './constants.js';
import { applyManagedGitignore } from './gitignore.js';
import { isPlainObject, parseManifest, serializeManifest } from './manifest.js';
import { applyPlaceholders, parseJsonUnknown, sha256Text } from './text.js';
import type { GitignorePlan, Manifest } from './types.js';

/**
 * Return true if path `p` exists on disk (including dangling symlinks).
 */
export function existsPath(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Return true if path `p` exists and is a symbolic link.
 */
export function isSymlinkPath(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

function isRelativeInside(rel: string): boolean {
  if (rel === '') {
    return true;
  }
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || rel.startsWith('../') || path.isAbsolute(rel)) {
    return false;
  }
  return true;
}

function resolveContainedSegments(absRoot: string, realRoot: string, targetPath: string): string[] {
  if (typeof targetPath !== 'string' || targetPath.includes('\0')) {
    throw new SilibotError('PATH_ESCAPE', 'Invalid target path.');
  }

  // Defense-in-depth: detect symlinks hidden behind unnormalized ".." segments
  const rawParts = targetPath.split(/[\\/]/);
  if (rawParts.includes('..')) {
    let rawSuffix: string | null = null;
    if (!path.isAbsolute(targetPath)) {
      rawSuffix = targetPath;
    } else if (targetPath.startsWith(absRoot + path.sep)) {
      rawSuffix = targetPath.slice(absRoot.length + 1);
    } else if (targetPath.startsWith(realRoot + path.sep)) {
      rawSuffix = targetPath.slice(realRoot.length + 1);
    }
    if (rawSuffix !== null) {
      let walkCur = realRoot;
      for (const seg of rawSuffix.split(/[\\/]/)) {
        if (!seg || seg === '.') continue;
        if (seg === '..') break;
        walkCur = path.join(walkCur, seg);
        let st: fs.Stats;
        try {
          st = fs.lstatSync(walkCur);
        } catch {
          break;
        }
        if (st.isSymbolicLink()) {
          throw new SilibotError('SYMLINK_FORBIDDEN', `Refusing to follow symlink inside workspace: ${targetPath}`);
        }
      }
    }
  }

  const absTarget = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(absRoot, targetPath);

  const relFromAbs = path.relative(absRoot, absTarget);
  const relFromReal = path.relative(realRoot, absTarget);

  let relPath: string;
  if (isRelativeInside(relFromAbs)) {
    relPath = relFromAbs;
  } else if (isRelativeInside(relFromReal)) {
    relPath = relFromReal;
  } else {
    throw new SilibotError('PATH_ESCAPE', `Path escapes workspace root: ${targetPath}`);
  }

  return relPath === '' ? [] : relPath.split(path.sep).filter(Boolean);
}

/**
 * Assert that `targetPath` resolves cleanly inside `rootDir` with no symlink traversal or root escape.
 */
export function assertSafeInsideRoot(rootDir: string, targetPath: string): string {
  if (typeof targetPath !== 'string' || targetPath.includes('\0')) {
    throw new SilibotError('PATH_ESCAPE', 'Invalid target path.');
  }

  const absRoot = path.resolve(rootDir);
  const realRoot = fs.realpathSync(absRoot);
  const segments = resolveContainedSegments(absRoot, realRoot, targetPath);

  let cur = realRoot;
  let nearestExisting = realRoot;

  for (const seg of segments) {
    cur = path.join(cur, seg);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch (err: unknown) {
      const code = getErrorCode(err);
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        break;
      }
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new SilibotError('SYMLINK_FORBIDDEN', `Refusing to follow symlink inside workspace: ${targetPath}`);
    }
    nearestExisting = cur;
  }

  const realNearest = fs.realpathSync(nearestExisting);
  const realRel = path.relative(realRoot, realNearest);
  if (!isRelativeInside(realRel)) {
    throw new SilibotError('PATH_ESCAPE', `Resolved path escapes workspace root: ${targetPath}`);
  }

  return segments.length === 0 ? realRoot : path.join(realRoot, ...segments);
}

/**
 * Convert `absPath` to a POSIX relative path under `rootDir` (handling symlinked temp roots like /var -> /private/var).
 */
export function toPosixRel(rootDir: string, absPath: string): string {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedAbs = path.resolve(absPath);
  let rel = path.relative(resolvedRoot, resolvedAbs);

  // Handle macOS /var -> /private/var or /tmp -> /private/tmp mismatch between rootDir and absPath
  if (rel === '..' || rel.startsWith(`..${path.sep}`)) {
    try {
      const realRoot = fs.realpathSync(resolvedRoot);
      const realAbs = fs.realpathSync(resolvedAbs);
      const realRel = path.relative(realRoot, realAbs);
      if (realRel !== '..' && !realRel.startsWith(`..${path.sep}`)) {
        rel = realRel;
      }
    } catch {
      // fall back to lexical relative path
    }
  }

  let posix = rel.split(path.sep).join('/').replace(/\\/g, '/');
  while (posix.startsWith('./')) {
    posix = posix.slice(2);
  }
  return posix;
}

/**
 * Generate a timestamped unique operation ID for backups and conflict artifacts.
 */
export function makeOpId(): string {
  const now = new Date();
  const pad = (n: number): string => String(n).padStart(2, '0');
  const stamp =
    `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}` +
    `T${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}Z`;
  const suffix = crypto.randomBytes(3).toString('hex');
  return `${stamp}-${suffix}`;
}

const LOCK_REL = `${INTERNAL_DIR}/lock`;

export type LockState =
  | { kind: 'none' }
  | { kind: 'live' | 'stale' | 'unknown'; detail: string };

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    // Only ESRCH proves the process is gone; EPERM means it exists but belongs to someone else.
    return getErrorCode(err) !== 'ESRCH';
  }
}

export interface CopyTreeOptions {
  skipNames?: Iterable<string>;
  replacements?: Record<string, string | number | boolean | null | undefined> | null;
  overwrite?: boolean;
  jailSrcToRoot?: boolean;
  /** Return true to leave a source entry (path relative to `srcAbsDir`) out of the copy. */
  exclude?: (relFromSrc: string) => boolean;
}

/**
 * Root-jailed workspace abstraction owning safe filesystem access, locking, manifest I/O,
 * `.gitignore` synchronization, and bot directory discovery.
 */
export class Workspace {
  readonly absRoot: string;
  readonly rootDir: string;

  constructor(rootDir: string) {
    this.absRoot = path.resolve(rootDir);
    this.rootDir = fs.realpathSync(this.absRoot);
  }

  /**
   * Locate the nearest sili-bot instance root via `SILIBOT_ROOT` or walking upward from `startDir`.
   */
  static findRoot(startDir: string = process.cwd()): string | null {
    const envRoot = process.env.SILIBOT_ROOT;
    if (typeof envRoot === 'string' && envRoot.trim().length > 0) {
      const resolvedEnvRoot = path.resolve(envRoot.trim());
      const manifestPath = path.join(resolvedEnvRoot, MANIFEST_FILE);
      if (!existsPath(manifestPath)) {
        throw new SilibotError(
          'INVALID_SILIBOT_ROOT',
          `SILIBOT_ROOT is set to "${resolvedEnvRoot}", but ${MANIFEST_FILE} was not found there.`,
        );
      }
      return resolvedEnvRoot;
    }

    let cur = path.resolve(startDir);
    while (true) {
      if (existsPath(path.join(cur, MANIFEST_FILE))) {
        return cur;
      }
      const parent = path.dirname(cur);
      if (parent === cur) {
        return null;
      }
      cur = parent;
    }
  }

  /**
   * Return the workspace root that contains `dir` (excluding `dir` itself), ignoring `SILIBOT_ROOT`.
   */
  static findEnclosingRoot(dir: string): string | null {
    let cur = path.resolve(dir);
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) return null;
      if (existsPath(path.join(parent, MANIFEST_FILE))) return parent;
      cur = parent;
    }
  }

  /**
   * Open an existing sili-bot workspace or throw `SilibotError('NOT_IN_INSTANCE', ...)`.
   */
  static open(startDir: string = process.cwd()): Workspace {
    const root = Workspace.findRoot(startDir);
    if (!root) {
      throw new SilibotError(
        'NOT_IN_INSTANCE',
        `Not inside a sili-bot instance (${MANIFEST_FILE} not found). Run '${CLI_BIN} init' first.`,
      );
    }
    return new Workspace(root);
  }

  /**
   * Ensure `targetDir` exists as a directory (creating recursively if absent) and return a `Workspace`.
   */
  static init(targetDir: string): Workspace {
    if (typeof targetDir !== 'string' || targetDir.length === 0 || targetDir.includes('\0')) {
      throw new SilibotError('INVALID_TARGET_DIR', 'Invalid target directory path.');
    }
    const resolved = path.resolve(targetDir);
    if (existsPath(resolved)) {
      let st: fs.Stats;
      try {
        st = fs.statSync(resolved);
      } catch (err: unknown) {
        throw new SilibotError(
          'INVALID_TARGET_DIR',
          `Cannot access target directory '${resolved}': ${getErrorMessage(err)}`,
        );
      }
      if (!st.isDirectory()) {
        throw new SilibotError(
          'INVALID_TARGET_DIR',
          `Target path '${resolved}' exists and is not a directory.`,
        );
      }
    } else {
      try {
        fs.mkdirSync(resolved, { recursive: true });
      } catch (err: unknown) {
        throw new SilibotError(
          'INVALID_TARGET_DIR',
          `Failed to create target directory '${resolved}': ${getErrorMessage(err)}`,
        );
      }
    }
    return new Workspace(resolved);
  }

  /**
   * Resolve a relative or workspace-contained path safely inside `this.rootDir`.
   */
  resolveSafe(targetPath: string): string {
    return assertSafeInsideRoot(this.absRoot, targetPath);
  }

  /**
   * Convert an absolute path inside the workspace to a POSIX relative path.
   */
  toRel(absPath: string): string {
    return toPosixRel(this.rootDir, absPath);
  }

  #inspectLeaf(relPath: string): { absLeaf: string | null; parentUnsafe: boolean } {
    const segments = resolveContainedSegments(this.absRoot, this.rootDir, relPath);
    if (segments.length === 0) {
      return { absLeaf: this.rootDir, parentUnsafe: false };
    }
    let cur = this.rootDir;
    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i];
      if (!seg) continue;
      cur = path.join(cur, seg);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(cur);
      } catch {
        return { absLeaf: null, parentUnsafe: false };
      }
      // Never traverse through an intermediate symlink.
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return { absLeaf: null, parentUnsafe: true };
      }
    }
    const lastSeg = segments[segments.length - 1];
    if (!lastSeg) {
      return { absLeaf: cur, parentUnsafe: false };
    }
    return { absLeaf: path.join(cur, lastSeg), parentUnsafe: false };
  }

  /**
   * Return true if `relPath` exists inside the workspace (including leaf symlinks, without following symlinks).
   */
  exists(relPath: string): boolean {
    const { absLeaf } = this.#inspectLeaf(relPath);
    return absLeaf !== null && existsPath(absLeaf);
  }

  /**
   * Return true if `relPath` exists as a symbolic link inside the workspace.
   */
  isSymlink(relPath: string): boolean {
    const { absLeaf } = this.#inspectLeaf(relPath);
    return absLeaf !== null && isSymlinkPath(absLeaf);
  }

  /**
   * Return `fs.Stats` for `relPath`, rejecting root escapes and any symlink along the path.
   */
  stat(relPath: string): fs.Stats {
    const safe = this.resolveSafe(relPath);
    return fs.statSync(safe);
  }

  /**
   * Read UTF-8 text from a regular non-symlink file inside the workspace.
   */
  readText(relPath: string): string {
    return this.readBytes(relPath).toString('utf8');
  }

  /**
   * Read raw bytes from a regular non-symlink file inside the workspace using `O_NOFOLLOW` when supported.
   */
  readBytes(relPath: string): Buffer {
    const safe = this.resolveSafe(relPath);
    if (isSymlinkPath(safe)) {
      throw new SilibotError('SYMLINK_FORBIDDEN', `Refusing to read symlink: ${relPath}`);
    }
    const noFollowFlag = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
    let fd: number;
    try {
      fd = fs.openSync(safe, noFollowFlag);
    } catch (err: unknown) {
      if (getErrorCode(err) === 'ELOOP') {
        throw new SilibotError('SYMLINK_FORBIDDEN', `Refusing to read symlink: ${relPath}`);
      }
      throw err;
    }
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile()) {
        throw new SilibotError(
          st.isDirectory() ? 'EISDIR' : 'EINVAL',
          `Expected regular file at '${relPath}'.`,
        );
      }
      return fs.readFileSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }

  /**
   * Compute normalized SHA-256 hex digest of a file inside the workspace.
   */
  sha256(relPath: string) {
    return sha256Text(this.readText(relPath));
  }

  /**
   * Safely create directory `relPath` (and missing ancestors) without traversing symlinks.
   */
  ensureDir(relPath: string): string {
    const safeDir = this.resolveSafe(relPath);
    const rel = path.relative(this.rootDir, safeDir);
    if (rel === '') {
      return this.rootDir;
    }

    let cur = this.rootDir;
    for (const seg of rel.split(path.sep).filter(Boolean)) {
      cur = path.join(cur, seg);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(cur);
      } catch (err: unknown) {
        if (getErrorCode(err) === 'ENOENT') {
          fs.mkdirSync(cur);
          continue;
        }
        throw err;
      }
      if (st.isSymbolicLink()) {
        throw new SilibotError('SYMLINK_FORBIDDEN', `Refusing to traverse symlink directory: ${cur}`);
      }
      if (!st.isDirectory()) {
        throw new SilibotError('ENOTDIR', `Expected directory but found non-directory: ${cur}`);
      }
    }
    return safeDir;
  }

  /**
   * Atomically write `content` (string or Buffer) to `relPath`, rejecting symlinks and directories.
   * Without an explicit `mode`, a file that already exists keeps its own.
   */
  writeAtomic(
    relPath: string,
    content: string | Buffer,
    { mode }: { mode?: number | undefined } = {},
  ): void {
    const safeTarget = this.resolveSafe(relPath);

    if (isSymlinkPath(safeTarget)) {
      throw new SilibotError('SYMLINK_FORBIDDEN', `Refusing to overwrite symlink: ${relPath}`);
    }
    try {
      const existingStat = fs.lstatSync(safeTarget);
      if (existingStat.isDirectory()) {
        throw new SilibotError('EISDIR', `Refusing to overwrite directory with file: ${relPath}`);
      }
      mode ??= existingStat.mode & 0o777;
    } catch (err: unknown) {
      if (getErrorCode(err) !== 'ENOENT') {
        throw err;
      }
    }

    const parentDir = path.dirname(safeTarget);
    this.ensureDir(parentDir);

    const rand = crypto.randomBytes(6).toString('hex');
    const tmpPath = path.join(parentDir, `.silibot-tmp-${process.pid}-${rand}`);

    try {
      if (Buffer.isBuffer(content)) {
        fs.writeFileSync(tmpPath, content, { flag: 'wx', mode: mode ?? 0o666 });
      } else {
        fs.writeFileSync(tmpPath, String(content), { encoding: 'utf8', flag: 'wx', mode: mode ?? 0o666 });
      }
      if (mode !== undefined) {
        fs.chmodSync(tmpPath, mode);
      }
      if (isSymlinkPath(safeTarget)) {
        throw new SilibotError('SYMLINK_FORBIDDEN', `Refusing to overwrite symlink: ${relPath}`);
      }
      fs.renameSync(tmpPath, safeTarget);
    } catch (err: unknown) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // best effort cleanup
      }
      throw err;
    }
  }

  /**
   * Safely remove a regular file inside the workspace; refuses symlinks and directories.
   */
  removeFile(relPath: string): boolean {
    const safe = this.resolveSafe(relPath);
    if (isSymlinkPath(safe)) {
      throw new SilibotError('SYMLINK_FORBIDDEN', `Refusing to remove symlink: ${relPath}`);
    }
    if (!existsPath(safe)) {
      return false;
    }
    const st = fs.lstatSync(safe);
    if (st.isDirectory()) {
      throw new SilibotError('EISDIR', `Refusing to remove directory as file: ${relPath}`);
    }
    fs.unlinkSync(safe);
    return true;
  }

  /**
   * Copy `srcAbsPath` to `destRelPath` only if `destRelPath` does not already exist.
   */
  copyFileIfMissing(srcAbsPath: string, destRelPath: string): 'created' | 'skipped' {
    const safeDest = this.resolveSafe(destRelPath);
    if (existsPath(safeDest)) {
      return 'skipped';
    }
    const content = fs.readFileSync(srcAbsPath);
    const st = fs.statSync(srcAbsPath);
    const isExec = (st.mode & 0o111) !== 0;
    const opts = isExec ? { mode: st.mode & 0o777 } : {};
    this.writeAtomic(safeDest, content, opts);
    return 'created';
  }

  /**
   * Copy a directory tree from `srcAbsDir` into `destRelDir`, preserving executable bits (or, for
   * jailed sources, the whole file mode),
   * optionally substituting placeholders, skipping symlinks, and optionally jailing source reads.
   */
  copyTree(
    srcAbsDir: string,
    destRelDir: string,
    { skipNames = [], replacements = null, overwrite = false, jailSrcToRoot = false, exclude }: CopyTreeOptions = {},
  ): { created: string[]; skipped: string[]; excluded: string[] } {
    const created: string[] = [];
    const skipped: string[] = [];
    const excluded: string[] = [];
    const skipSet = skipNames instanceof Set ? skipNames : new Set(skipNames);
    const effectiveSrcDir = jailSrcToRoot ? this.resolveSafe(srcAbsDir) : path.resolve(srcAbsDir);
    const safeDestRoot = this.ensureDir(destRelDir);

    const walk = (curSrc: string, curDest: string, relPrefix: string): void => {
      const entries = fs.readdirSync(curSrc, { withFileTypes: true });
      for (const entry of entries) {
        const relFromSrc = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        if (skipSet.has(entry.name) || skipSet.has(relFromSrc)) {
          continue;
        }
        const childSrc = path.join(curSrc, entry.name);
        if (entry.isSymbolicLink() || isSymlinkPath(childSrc) || exclude?.(relFromSrc)) {
          excluded.push(relFromSrc);
          continue;
        }
        if (jailSrcToRoot) {
          this.resolveSafe(childSrc);
        }

        const childDest = path.join(curDest, entry.name);
        if (entry.isDirectory()) {
          this.ensureDir(childDest);
          walk(childSrc, childDest, relFromSrc);
        } else if (entry.isFile()) {
          const safeChildDest = this.resolveSafe(childDest);
          const relToRoot = this.toRel(safeChildDest);
          if (!overwrite && existsPath(safeChildDest)) {
            skipped.push(relToRoot);
            continue;
          }

          const st = fs.statSync(childSrc);
          const buf = jailSrcToRoot ? this.readBytes(childSrc) : fs.readFileSync(childSrc);
          // Files from the workspace keep their mode, so a private file never becomes readable to others.
          const keepMode = jailSrcToRoot || (st.mode & 0o111) !== 0;
          const opts = keepMode ? { mode: st.mode & 0o777 } : {};

          let payload: string | Buffer = buf;
          if (replacements && typeof replacements === 'object' && buf.indexOf(0) === -1) {
            payload = applyPlaceholders(buf.toString('utf8'), replacements);
          }

          this.writeAtomic(safeChildDest, payload, opts);
          created.push(relToRoot);
        }
      }
    };

    walk(effectiveSrcDir, safeDestRoot, '');
    return { created, skipped, excluded };
  }

  /**
   * List sorted bot directory names (including symlinks) under `bots/`.
   */
  listBotDirs(): string[] {
    const botsDir = path.join(this.rootDir, 'bots');
    if (!existsPath(botsDir) || isSymlinkPath(botsDir)) {
      return [];
    }
    try {
      if (!fs.statSync(botsDir).isDirectory()) {
        return [];
      }
      return fs
        .readdirSync(botsDir, { withFileTypes: true })
        .filter((e) => !e.name.startsWith('.') && (e.isDirectory() || e.isSymbolicLink()))
        .map((e) => e.name)
        .sort();
    } catch {
      return [];
    }
  }

  /**
   * List sorted bot directories under `bots/` that are not registered in `manifest.bots`.
   */
  listUnregisteredBotDirs(manifest: Pick<Manifest, 'bots'>): string[] {
    const bots = manifest?.bots ?? {};
    return this.listBotDirs().filter(
      (name) => !Object.prototype.hasOwnProperty.call(bots, name),
    );
  }

  /**
   * Check whether `entryName` collides case-insensitively inside `parentRelDir`.
   */
  hasCaseInsensitiveEntry(parentRelDir: string, entryName: string): string | null {
    if (typeof entryName !== 'string' || entryName.length === 0) {
      return null;
    }
    const safeParent = this.resolveSafe(parentRelDir);
    let entries: string[];
    try {
      entries = fs.readdirSync(safeParent);
    } catch (err: unknown) {
      const code = getErrorCode(err);
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return null;
      }
      throw err;
    }

    const targetLower = entryName.toLowerCase();
    let exactMatch: string | null = null;
    for (const name of entries) {
      if (name.toLowerCase() === targetLower) {
        if (name !== entryName) {
          return name;
        }
        exactMatch = name;
      }
    }
    return exactMatch;
  }

  /**
   * Inspect `.silibot/lock` without modifying it.
   */
  inspectLock(): LockState {
    let raw: string;
    try {
      raw = this.readText(LOCK_REL);
    } catch (err: unknown) {
      return getErrorCode(err) === 'ENOENT' ? { kind: 'none' } : { kind: 'unknown', detail: '' };
    }

    let info: unknown;
    try {
      info = parseJsonUnknown(raw);
    } catch {
      return { kind: 'unknown', detail: '' };
    }
    if (!isPlainObject(info) || typeof info.pid !== 'number' || !Number.isInteger(info.pid) || info.pid <= 0) {
      return { kind: 'unknown', detail: '' };
    }

    const createdAt = typeof info.createdAt === 'string' && info.createdAt ? info.createdAt : 'unknown';
    const detail = ` (pid=${info.pid}, createdAt=${createdAt})`;
    // A pid only means something on the machine that wrote it, and v0.1.0 locks carry no hostname.
    if (info.hostname !== os.hostname()) {
      return { kind: 'unknown', detail };
    }
    return { kind: isProcessAlive(info.pid) ? 'live' : 'stale', detail };
  }

  /**
   * Remove a lock whose owner process is gone. Age alone is never treated as proof.
   *
   * Only the holder of the guard file may remove a stale lock, and it checks again first. Without the
   * guard, a slow process could remove the fresh lock of one that had already reclaimed the stale one.
   * If a crash leaves the guard behind, stale locks simply need manual removal again.
   */
  #reclaimStaleLock(lockPath: string): void {
    const guardPath = path.join(this.ensureDir(`${INTERNAL_DIR}/tmp`), 'lock-reclaim');
    try {
      fs.closeSync(fs.openSync(guardPath, 'wx'));
    } catch (err: unknown) {
      if (getErrorCode(err) === 'EEXIST') return;
      throw err;
    }
    try {
      if (this.inspectLock().kind === 'stale') {
        fs.unlinkSync(lockPath);
      }
    } finally {
      fs.unlinkSync(guardPath);
    }
  }

  /**
   * Acquire `.silibot/lock` exclusively for the duration of `fn`, always releasing in `finally`.
   */
  async withLock<T>(fn: () => T | Promise<T>): Promise<T> {
    // Not `resolveSafe`: it throws ENOENT if the holder releases the lock halfway through the check.
    // `ensureDir` rejects a symlinked parent, and opening with `wx` never follows a symlinked lock.
    const lockPath = path.join(this.ensureDir(INTERNAL_DIR), path.basename(LOCK_REL));

    if (this.inspectLock().kind === 'stale') {
      this.#reclaimStaleLock(lockPath);
    }

    let fd: number;
    try {
      fd = fs.openSync(lockPath, 'wx');
    } catch (err: unknown) {
      if (getErrorCode(err) === 'EEXIST') {
        const holder = this.inspectLock();
        const detail = holder.kind === 'none' ? '' : holder.detail;
        throw new SilibotError(
          'LOCKED',
          `Workspace is locked by another silibot operation${detail}. If no other process is running, remove ${LOCK_REL} and retry.`,
        );
      }
      throw err;
    }

    const payload =
      JSON.stringify(
        {
          pid: process.pid,
          hostname: os.hostname(),
          token: crypto.randomBytes(8).toString('hex'),
          createdAt: new Date().toISOString(),
        },
        null,
        2,
      ) + '\n';
    try {
      fs.writeFileSync(fd, payload, 'utf8');
    } finally {
      fs.closeSync(fd);
    }

    try {
      return await fn();
    } finally {
      try {
        // Never release a lock that someone else now owns.
        if (fs.readFileSync(lockPath, 'utf8') === payload) {
          fs.unlinkSync(lockPath);
        }
      } catch (err: unknown) {
        if (getErrorCode(err) !== 'ENOENT') {
          throw err;
        }
      }
    }
  }

  /**
   * Throw `PENDING_UPDATE` when an interrupted update still has to be rolled back.
   */
  assertNoPendingUpdate(): void {
    if (this.exists(UPDATE_JOURNAL_REL)) {
      throw new SilibotError(
        'PENDING_UPDATE',
        `Found incomplete update journal at ${UPDATE_JOURNAL_REL}. Run '${CLI_BIN} update --recover' first to restore backed-up files and clear the journal.`,
      );
    }
  }

  /**
   * Return true if `.silibot.json` exists in the workspace root.
   */
  hasManifest(): boolean {
    return this.exists(MANIFEST_FILE);
  }

  /**
   * Read and validate `.silibot.json` from the workspace root.
   */
  readManifest(): Manifest {
    let raw: string;
    try {
      raw = this.readText(MANIFEST_FILE);
    } catch (err: unknown) {
      if (err instanceof SilibotError) {
        throw err;
      }
      throw new SilibotError(
        'CORRUPT_MANIFEST',
        `Failed to read ${MANIFEST_FILE}: ${getErrorMessage(err)}`,
      );
    }
    return parseManifest(raw);
  }

  /**
   * Atomically serialize and write `manifest` to `.silibot.json`.
   */
  writeManifest(manifest: Manifest): void {
    this.writeAtomic(MANIFEST_FILE, serializeManifest(manifest));
  }

  /**
   * Inspect `.gitignore` and compute the managed-block update plan without writing to disk.
   */
  planGitignoreSync(blockBody: string): GitignorePlan {
    if (this.isSymlink('.gitignore')) {
      return {
        kind: 'symlink',
        error: "Refusing to modify '.gitignore' because it is a symlink.",
      };
    }

    this.resolveSafe('.gitignore');
    const existedBefore = this.exists('.gitignore');
    const existingContent = existedBefore ? this.readText('.gitignore') : '';
    const res = applyManagedGitignore(existingContent, blockBody);
    switch (res.kind) {
      case 'corrupt':
        return { kind: 'corrupt', error: res.error };
      case 'ok':
        if (!res.changed) {
          return { kind: 'unchanged', existedBefore };
        }
        return {
          kind: 'update',
          existedBefore,
          existingContent,
          nextContent: res.content,
        };
      default: {
        const _exhaustive: never = res;
        return _exhaustive;
      }
    }
  }

  /**
   * Apply the managed `.gitignore` block atomically, throwing `SilibotError` on symlink or corrupt markers.
   */
  syncGitignore(blockBody: string): 'created' | 'updated' | 'skipped' {
    const plan = this.planGitignoreSync(blockBody);
    switch (plan.kind) {
      case 'symlink':
        throw new SilibotError('SYMLINK_FORBIDDEN', plan.error);
      case 'corrupt':
        throw new SilibotError('CORRUPT_GITIGNORE', plan.error);
      case 'unchanged':
        return 'skipped';
      case 'update':
        this.writeAtomic('.gitignore', plan.nextContent);
        return plan.existedBefore ? 'updated' : 'created';
      default: {
        const _exhaustive: never = plan;
        return _exhaustive;
      }
    }
  }
}
