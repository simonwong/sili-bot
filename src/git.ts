import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { normalizeRelInput } from './text.js';
import type {
  DirtyGitFile,
  GitAdapter,
  GitInitResult,
  GitRunResult,
  GitRunner,
  GitTrackedFilesResult,
} from './types.js';
import { existsPath, isSymlinkPath } from './workspace.js';

function defaultRunGit(args: string[], cwd: string): GitRunResult {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    // Node's 1 MiB default makes `git ls-files` fail on large workspaces and hides tracked secrets.
    maxBuffer: 256 * 1024 * 1024,
  });
  return {
    status: res.status,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    error: res.error || null,
  };
}

/**
 * Create a narrow Git adapter scoped to `rootDir` with an optional injectable `runGit` runner for tests.
 */
export function createGitAdapter(
  rootDir: string,
  { runGit = defaultRunGit }: { runGit?: GitRunner } = {},
): GitAdapter {
  const resolvedRoot = path.resolve(rootDir);
  const gitEntryPath = path.join(resolvedRoot, '.git');

  function execGit(args: string[]): GitRunResult {
    const res = runGit(args, resolvedRoot) || {};
    return {
      status: res.status ?? null,
      stdout: res.stdout ?? '',
      stderr: res.stderr ?? '',
      error: res.error ?? null,
    };
  }

  function hasGitDir(): boolean {
    return !isSymlinkPath(gitEntryPath) && existsPath(gitEntryPath);
  }

  function init(): GitInitResult {
    if (isSymlinkPath(gitEntryPath)) {
      return { status: 'unavailable', reason: '.git is a symlink' };
    }
    if (hasGitDir()) {
      return { status: 'existing' };
    }
    const res = execGit(['init']);
    if (res.error || res.status !== 0) {
      const reason = res.error
        ? res.error.message
        : (res.stderr || res.stdout || `exit code ${res.status}`).trim();
      return { status: 'unavailable', reason };
    }
    return { status: 'initialized' };
  }

  function hasHead(): boolean {
    if (!hasGitDir()) {
      return false;
    }
    const res = execGit(['rev-parse', '--verify', 'HEAD']);
    return !res.error && res.status === 0;
  }

  function getDirtyFiles(relPaths: readonly string[]): DirtyGitFile[] {
    const targets = relPaths.filter(Boolean);
    if (targets.length === 0 || !hasGitDir() || !hasHead()) {
      return [];
    }

    const res = execGit(['status', '--porcelain', '-z', '--', ...targets]);
    if (res.error || res.status !== 0) {
      return [];
    }

    const records = String(res.stdout).split('\0');
    const dirty: DirtyGitFile[] = [];
    for (let i = 0; i < records.length; i++) {
      const rec = records[i];
      if (!rec || rec.length < 4) continue;
      const code = rec.slice(0, 2);
      const filePath = rec.slice(3);
      const c0 = code[0];
      const c1 = code[1];
      const isRenameOrCopy = c0 === 'R' || c0 === 'C' || c1 === 'R' || c1 === 'C';
      if (isRenameOrCopy) {
        // In porcelain -z mode, renames and copies emit `XY new_path\0orig_path\0`; skip orig_path.
        i += 1;
      }
      if (code === '??') continue;
      dirty.push({ code, relPath: normalizeRelInput(filePath) });
    }
    return dirty;
  }

  function listTrackedFiles(): GitTrackedFilesResult {
    if (!hasGitDir()) {
      return { ok: false, error: 'No .git directory at workspace root.' };
    }
    const res = execGit(['ls-files', '-z']);
    if (res.error || res.status !== 0) {
      const reason = res.error
        ? res.error.message
        : (res.stderr || res.stdout || `exit code ${res.status}`).trim();
      return { ok: false, error: reason || 'git ls-files failed' };
    }
    const files = String(res.stdout)
      .split('\0')
      .filter(Boolean)
      .map((relPath) => relPath.replace(/\\/g, '/'));
    return { ok: true, files };
  }

  return {
    hasGitDir,
    init,
    hasHead,
    getDirtyFiles,
    listTrackedFiles,
  };
}
