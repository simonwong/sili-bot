import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseBotJson } from '../dist/bots.js';
import { parseManifest } from '../dist/manifest.js';
import type { BotJson, Manifest } from '../dist/types.js';

export const REPO_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
export const CLI_PATH = path.join(REPO_ROOT, 'bin', 'silibot.mjs');
export const TEMPLATES_DIR = path.join(REPO_ROOT, 'templates');

export interface CommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error: Error | null;
}

export function createTempDir(prefix = 'silibot-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return fs.realpathSync(dir);
}

export function removeDir(dir: string): void {
  if (dir && fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function runCli(
  args: readonly string[],
  { cwd = REPO_ROOT, env = {} }: { cwd?: string; env?: Record<string, string | undefined> } = {},
): CommandResult {
  const mergedEnv: NodeJS.ProcessEnv = { ...process.env };
  delete mergedEnv.SILIBOT_ROOT;
  Object.assign(mergedEnv, env);

  const res = spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd,
    env: mergedEnv,
    encoding: 'utf8',
  });

  return {
    status: res.status,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    error: res.error || null,
  };
}

export function runGit(
  args: readonly string[],
  { cwd, env = {} }: { cwd: string; env?: Record<string, string | undefined> },
): CommandResult {
  const res = spawnSync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Sili Test',
      GIT_AUTHOR_EMAIL: 'sili-test@example.com',
      GIT_COMMITTER_NAME: 'Sili Test',
      GIT_COMMITTER_EMAIL: 'sili-test@example.com',
      ...env,
    },
    encoding: 'utf8',
  });

  return {
    status: res.status,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    error: res.error || null,
  };
}

export function gitCommitAll(cwd: string, message = 'test commit'): void {
  const add = runGit(['add', '-A'], { cwd });
  assert.equal(add.status, 0, `git add failed: ${add.stderr}`);
  const commit = runGit(['commit', '-m', message, '--allow-empty'], { cwd });
  assert.equal(commit.status, 0, `git commit failed: ${commit.stderr}`);
}

export function initInstance(
  targetDir: string,
  extraArgs: readonly string[] = [],
  { cwd = path.dirname(targetDir) }: { cwd?: string } = {},
): CommandResult {
  const res = runCli(['init', targetDir, ...extraArgs], { cwd });
  assert.equal(
    res.status,
    0,
    `silibot init failed (exit ${res.status}):\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`,
  );
  return res;
}

export function normalizeText(str: string): string {
  const lf = String(str).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (lf.length === 0) return '';
  return lf.endsWith('\n') ? lf : `${lf}\n`;
}

export function sha256Text(str: string): string {
  return crypto.createHash('sha256').update(normalizeText(str), 'utf8').digest('hex');
}

export function readText(filePath: string): string {
  return fs.readFileSync(filePath, 'utf8');
}

export function writeText(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

export function readManifestFile(filePath: string): Manifest {
  return parseManifest(readText(filePath));
}

export function readBotJsonFile(filePath: string): BotJson {
  const res = parseBotJson(readText(filePath));
  if (!res.ok) {
    assert.fail(`Invalid bot.json at ${filePath}: ${res.error}`);
  }
  return res.data;
}

export function writeJson(filePath: string, obj: unknown): void {
  writeText(filePath, `${JSON.stringify(obj, null, 2)}\n`);
}

export function exists(filePath: string): boolean {
  try {
    fs.lstatSync(filePath);
    return true;
  } catch {
    return false;
  }
}

export function listFilesRecursive(dir: string, relBase = dir): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFilesRecursive(abs, relBase));
    } else {
      results.push(path.relative(relBase, abs).split(path.sep).join('/'));
    }
  }
  return results.sort();
}
