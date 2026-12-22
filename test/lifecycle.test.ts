import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { CREDENTIAL_PATH_PATTERNS, getKitVersion } from '../dist/constants.js';
import { compareVersions } from '../dist/text.js';
import type { DoctorCheck } from '../dist/types.js';
import { applyUpdatePlan, planUpdate, recoverUpdate } from '../dist/update-engine.js';
import { Workspace } from '../dist/workspace.js';
import {
  REPO_ROOT,
  createTempDir,
  exists,
  gitCommitAll,
  initInstance,
  listFilesRecursive,
  readManifestFile,
  readText,
  removeDir,
  runCli,
  runGit,
  sha256Text,
  writeJson,
  writeText,
} from './helpers.js';

const JOURNAL = path.join('.silibot', 'tmp', 'in-progress.json');

function withWorkspace(fn: (target: string, root: string) => void): void {
  const root = createTempDir();
  try {
    const target = path.join(root, 'ws');
    initInstance(target);
    fn(target, root);
  } finally {
    removeDir(root);
  }
}

function addBot(target: string, id: string, ...extra: string[]): string {
  const res = runCli(['init', '--bot', id, ...extra], { cwd: target });
  assert.equal(res.status, 0, res.stderr);
  return res.stdout;
}

function setManifest(target: string, edit: (m: ReturnType<typeof readManifestFile>) => void): void {
  const file = path.join(target, '.silibot.json');
  const manifest = readManifestFile(file);
  edit(manifest);
  writeJson(file, manifest);
}

function doctorChecks(target: string, id: string): DoctorCheck[] {
  const res = runCli(['doctor', '--json'], { cwd: target });
  const report = JSON.parse(res.stdout) as { checks: DoctorCheck[] };
  return report.checks.filter((c) => c.id === id);
}

function deadPid(): number {
  const { pid } = spawnSync(process.execPath, ['-e', '']);
  assert.ok(pid);
  return pid;
}

test('compareVersions orders by semver precedence and rejects unparseable input', () => {
  const ordered = ['0.1.0-alpha', '0.1.0-alpha.1', '0.1.0-alpha.2', '0.1.0-alpha.10', '0.1.0-beta', '0.1.0', '0.2.0', '0.10.0', '1.0.0'];
  for (let i = 0; i < ordered.length; i++) {
    for (let j = 0; j < ordered.length; j++) {
      assert.equal(compareVersions(ordered[i] ?? '', ordered[j] ?? ''), Math.sign(i - j), `${ordered[i]} vs ${ordered[j]}`);
    }
  }
  assert.equal(compareVersions('1.0.0+a', '1.0.0+b'), 0);
  assert.equal(compareVersions('latest', '1.0.0'), null);
});

test('credential patterns and the managed .gitignore block agree', () => {
  withWorkspace((target) => {
    const secret = [
      '.env', '.env.local', '.env.production', 'bots/a/.env', 'bots/a/scripts/.env.prod',
      'bots/a/secrets/token.txt', 'bots/a/data/x/credentials.local.json', 'bots/a/credentials.json',
      'bots/a/auth.json', 'bots/a/scripts/id_ed25519', 'bots/a/scripts/.npmrc', '.netrc', 'bots/a/.git-credentials',
      'bots/a/scripts/.ssh/config', 'bots/a/scripts/.aws/credentials', 'bots/a/scripts/tls.pem',
      'bots/a/scripts/client_secret_1.json', 'bots/a/service-account.json',
    ];
    const harmless = [
      '.env.silibot.example', 'bots/a/.env.example', 'bots/a/.env.sample', 'bots/a/data/tokens.json',
      'bots/a/credentials.example.json', 'bots/a/scripts/environment.mjs', 'bots/a/client_secret.example.json', 'bots/a/scripts/npmrc.md',
      'bots/a/memory/topics/secrets.md',
    ];
    const isCredential = (p: string): boolean => CREDENTIAL_PATH_PATTERNS.some((re) => re.test(p));
    const isIgnored = (p: string): boolean => runGit(['check-ignore', '-q', '--no-index', p], { cwd: target }).status === 0;
    for (const p of secret) {
      assert.equal(isCredential(p), true, `${p} should match a credential pattern`);
      assert.equal(isIgnored(p), true, `${p} should be gitignored`);
    }
    for (const p of harmless) {
      assert.equal(isCredential(p), false, `${p} should not match a credential pattern`);
      assert.equal(isIgnored(p), false, `${p} should not be gitignored`);
    }
  });
});

test('clone copies only allowed paths, skips credentials inside them, and reports the rest', () => {
  withWorkspace((target) => {
    addBot(target, 'src-bot');
    const src = path.join(target, 'bots', 'src-bot');
    for (const [rel, body] of Object.entries({
      'scripts/run.mjs': 'run\n',
      'scripts/data/map.json': '{}\n',
      'scripts/AGENTS.md': 'notes\n',
      'scripts/.env.prod': 'K=1\n',
      'scripts/.npmrc': 'fixture\n',
      'scripts/node_modules/x/index.js': 'x\n',
      '.agents/skills/custom/SKILL.md': 'skill\n',
      '.env.production': 'K=1\n',
      'credentials.json': '{}\n',
      'secrets/token.txt': 't\n',
      'notes.txt': 'private\n',
    })) {
      writeText(path.join(src, rel), body);
    }

    writeText(path.join(src, 'scripts', 'private.txt'), 'x\n');
    fs.chmodSync(path.join(src, 'scripts', 'private.txt'), 0o600);

    const out = addBot(target, 'copy-bot', '--clone', 'src-bot');
    const files = listFilesRecursive(path.join(target, 'bots', 'copy-bot'));
    assert.deepEqual(files, [
      '.agents/skills/custom/SKILL.md', '.env.example', 'AGENTS.md', 'BOT.md', 'MEMORY.md', 'STATUS.md',
      'bot.json', 'scripts/AGENTS.md', 'scripts/data/map.json', 'scripts/private.txt', 'scripts/run.mjs',
    ]);
    assert.equal(fs.statSync(path.join(target, 'bots', 'copy-bot', 'scripts', 'private.txt')).mode & 0o077, 0);
    for (const left of ['.env.production', 'credentials.json', 'secrets', 'notes.txt', 'scripts/.env.prod', 'scripts/.npmrc']) {
      assert.match(out, new RegExp(`Not copied from 'src-bot':.*${left.replace(/\./g, '\\.')}`));
    }
  });
});

test('a failed init --bot leaves no partial bot and can be retried', { skip: process.getuid?.() === 0 }, () => {
  withWorkspace((target) => {
    addBot(target, 'src-bot');
    const locked = path.join(target, 'bots', 'src-bot', 'scripts', 'locked.txt');
    writeText(locked, 'x\n');
    fs.chmodSync(locked, 0o000);
    assert.equal(runCli(['init', '--bot', 'copy-bot', '--clone', 'src-bot'], { cwd: target }).status, 1);
    assert.equal(exists(path.join(target, 'bots', 'copy-bot')), false);
    assert.deepEqual(fs.readdirSync(path.join(target, '.silibot', 'tmp')), []);

    fs.chmodSync(locked, 0o644);
    addBot(target, 'copy-bot', '--clone', 'src-bot');
  });
});

test('archive moves a bot aside, frees its ID, and cleans up manually removed bots', () => {
  withWorkspace((target) => {
    addBot(target, 'old-bot');
    writeText(path.join(target, 'bots', 'old-bot', 'data', 'keep.txt'), 'keep\n');

    const res = runCli(['archive', 'old-bot'], { cwd: target });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(exists(path.join(target, 'bots', 'old-bot')), false);
    const archived = listFilesRecursive(path.join(target, '.silibot', 'archive'));
    assert.ok(archived.some((f) => /^old-bot-[^/]+\/data\/keep\.txt$/.test(f)), archived.join('\n'));
    const manifest = readManifestFile(path.join(target, '.silibot.json'));
    assert.deepEqual(manifest.bots, {});
    assert.equal('bots/old-bot/AGENTS.md' in manifest.managed, false);

    addBot(target, 'old-bot');
    fs.rmSync(path.join(target, 'bots', 'old-bot'), { recursive: true });
    assert.match(doctorChecks(target, 'bot-metadata')[0]?.hint ?? '', /archive old-bot/);
    assert.equal(runCli(['archive', 'old-bot'], { cwd: target }).status, 0);
    assert.equal(runCli(['update', '--check'], { cwd: target }).stdout.includes('old-bot'), false);

    for (const bad of ['old-bot', '../ws', '.', 'a/b', '']) {
      assert.equal(runCli(['archive', bad], { cwd: target }).status, 1, `archive '${bad}' must fail`);
    }
  });
});

test('init --bot and archive undo the move when the manifest cannot be saved', { skip: process.getuid?.() === 0 }, () => {
  withWorkspace((target) => {
    addBot(target, 'old-bot');
    const before = readText(path.join(target, '.silibot.json'));
    fs.chmodSync(target, 0o555);
    try {
      assert.equal(runCli(['init', '--bot', 'new-bot'], { cwd: target }).status, 1);
      assert.equal(runCli(['archive', 'old-bot'], { cwd: target }).status, 1);
    } finally {
      fs.chmodSync(target, 0o755);
    }
    assert.equal(exists(path.join(target, 'bots', 'new-bot')), false);
    assert.equal(exists(path.join(target, 'bots', 'old-bot', 'BOT.md')), true);
    assert.equal(readText(path.join(target, '.silibot.json')), before);
    addBot(target, 'new-bot');
    assert.equal(runCli(['archive', 'old-bot'], { cwd: target }).status, 0);
  });
});

test('bot IDs that would make the manifest unreadable are rejected', () => {
  withWorkspace((target) => {
    for (const id of ['constructor', 'prototype']) {
      assert.equal(runCli(['init', '--bot', id], { cwd: target }).status, 1, id);
    }
    assert.equal(runCli(['update', '--check'], { cwd: target }).status, 0);
  });
});

test('archive keeps the registration when bots/ is a symlink or cannot be read', { skip: process.getuid?.() === 0 }, () => {
  withWorkspace((target, root) => {
    addBot(target, 'old-bot');
    const bots = path.join(target, 'bots');
    const before = readText(path.join(target, '.silibot.json'));

    fs.chmodSync(bots, 0o000);
    const unreadable = runCli(['archive', 'old-bot'], { cwd: target });
    fs.chmodSync(bots, 0o755);
    assert.equal(unreadable.status, 1);

    fs.renameSync(bots, path.join(root, 'real-bots'));
    fs.symlinkSync(path.join(root, 'real-bots'), bots);
    assert.equal(runCli(['archive', 'old-bot'], { cwd: target }).status, 1);
    assert.equal(readText(path.join(target, '.silibot.json')), before);
  });
});

test('archive and init --bot refresh ignore rules from an older version first', () => {
  withWorkspace((target) => {
    addBot(target, 'old-bot');
    writeText(path.join(target, 'bots', 'old-bot', 'secrets', 'token.txt'), 'fixture\n');
    const outdated = 'mine\n# >>> sili-bot managed >>>\n.env\n# <<< sili-bot managed <<<\n';
    writeText(path.join(target, '.gitignore'), outdated);
    const res = runCli(['archive', 'old-bot'], { cwd: target });
    assert.match(res.stdout, /Refreshed the managed block/);
    assert.match(readText(path.join(target, '.gitignore')), /^mine\n/);
    assert.doesNotMatch(runGit(['ls-files', '-o', '--exclude-standard'], { cwd: target }).stdout, /\.silibot\/archive/);

    writeText(path.join(target, '.gitignore'), outdated);
    assert.equal(runCli(['archive', 'missing'], { cwd: target }).status, 1);
    assert.equal(runCli(['init', '--bot', 'x', '--clone', 'missing'], { cwd: target }).status, 1);
    assert.equal(readText(path.join(target, '.gitignore')), outdated, 'a failed command changes nothing');
    addBot(target, 'new-bot');
    assert.match(readText(path.join(target, '.gitignore')), /secrets\//);
  });
});

test('an older CLI refuses to write to a newer workspace, and doctor explains it', () => {
  withWorkspace((target) => {
    setManifest(target, (m) => { m.kitVersion = '999.0.0'; });
    writeText(path.join(target, '.gitignore'), '# >>> sili-bot managed >>>\nfuture-rule\n# <<< sili-bot managed <<<\n');
    const before = readText(path.join(target, '.silibot.json'));
    for (const args of [['update'], ['update', '--check'], ['init', '.'], ['init', '--bot', 'new-bot'], ['archive', 'x']]) {
      const res = runCli(args, { cwd: target });
      assert.equal(res.status, 1, args.join(' '));
      assert.match(res.stderr, /v999\.0\.0/, args.join(' '));
    }
    assert.equal(doctorChecks(target, 'kit-version')[0]?.severity, 'warn');
    assert.equal(runCli(['doctor', '--fix'], { cwd: target }).status, 0);
    assert.match(readText(path.join(target, '.gitignore')), /future-rule/);
    fs.rmSync(path.join(target, '.gitignore'));
    fs.rmSync(path.join(target, 'shared'), { recursive: true });
    runCli(['doctor', '--fix'], { cwd: target });
    assert.equal(exists(path.join(target, '.gitignore')), false);
    assert.equal(exists(path.join(target, 'shared')), false);
    assert.equal(readText(path.join(target, '.silibot.json')), before);
    assert.equal(exists(path.join(target, 'bots', 'new-bot')), false);
  });
});

test('files the kit no longer ships are retired instead of blocking update', () => {
  withWorkspace((target) => {
    const untouched = 'old skill\n';
    writeText(path.join(target, 'legacy', 'untouched.md'), untouched);
    writeText(path.join(target, 'legacy', 'edited.md'), 'my edit\n');
    const agents = readText(path.join(target, 'AGENTS.md'));
    setManifest(target, (m) => {
      for (const name of ['untouched', 'edited', 'gone']) {
        m.managed[`legacy/${name}.md`] = { template: `managed/${name}.md`, baseSha256: sha256Text(untouched) };
      }
      const entry = m.managed['AGENTS.md'];
      assert.ok(entry);
      entry.template = 'managed/renamed-since.md';
    });

    const res = runCli(['update'], { cwd: target });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(exists(path.join(target, 'legacy', 'untouched.md')), false);
    assert.equal(readText(path.join(target, 'legacy', 'edited.md')), 'my edit\n');
    assert.equal(readText(path.join(target, 'AGENTS.md')), agents);
    assert.ok(listFilesRecursive(path.join(target, '.silibot', 'backups')).some((f) => f.endsWith('legacy/untouched.md')));
    const { managed } = readManifestFile(path.join(target, '.silibot.json'));
    assert.deepEqual(Object.keys(managed).filter((k) => k.startsWith('legacy/')), []);
    assert.equal(managed['AGENTS.md']?.template, 'managed/root.AGENTS.md');
    assert.match(runCli(['update'], { cwd: target }).stdout, /already up to date/);
  });
});

test('update --keep settles a conflict, --accept resets a local edit, and unknown paths fail', () => {
  withWorkspace((target) => {
    const file = path.join(target, 'AGENTS.md');
    const upstream = readText(file);
    writeText(file, 'mine\n');
    setManifest(target, (m) => {
      m.managed['AGENTS.md'] = { template: 'managed/root.AGENTS.md', baseSha256: sha256Text('older upstream\n') };
    });
    assert.equal(runCli(['update'], { cwd: target }).status, 1);
    assert.equal(runCli(['update', '--keep', 'AGENTS.md'], { cwd: target }).status, 0);
    assert.equal(readText(file), 'mine\n');
    const next = runCli(['update'], { cwd: target });
    assert.equal(next.status, 0, next.stderr);
    assert.equal(readText(file), 'mine\n');

    assert.equal(runCli(['update', '--accept', 'AGENTS.md'], { cwd: target }).status, 0);
    assert.equal(readText(file), upstream);

    for (const args of [['--accept', 'AGENT.md'], ['--keep', 'BOT.md'], ['--accept', 'AGENTS.md', '--keep', 'AGENTS.md']]) {
      assert.equal(runCli(['update', ...args], { cwd: target }).status, 1, args.join(' '));
    }
  });
});

test('recovery restores what the update wrote but keeps files changed afterwards', () => {
  withWorkspace((target) => {
    const backup = '.silibot/backups/op';
    for (const name of ['written.md', 'edited.md']) {
      writeText(path.join(target, backup, name), 'before\n');
    }
    writeText(path.join(target, 'written.md'), 'update\n');
    writeText(path.join(target, 'edited.md'), 'someone else\n');
    writeText(path.join(target, 'added.md'), 'update\n');
    writeText(path.join(target, 'appeared.md'), 'someone else\n');
    const newSha = sha256Text('update\n');
    writeJson(path.join(target, JOURNAL), {
      opId: 'op',
      createdAt: '',
      backupDir: backup,
      targets: [
        { relPath: 'written.md', existedBefore: true, newSha },
        { relPath: 'edited.md', existedBefore: true, newSha },
        { relPath: 'added.md', existedBefore: false, newSha },
        { relPath: 'appeared.md', existedBefore: false, newSha },
      ],
    });
    assert.equal(doctorChecks(target, 'pending-update')[0]?.severity, 'error');
    for (const args of [['init', '.'], ['init', '--bot', 'x-bot'], ['archive', 'x-bot']]) {
      assert.match(runCli(args, { cwd: target }).stderr, /--recover/, args.join(' '));
    }

    const result = recoverUpdate(new Workspace(target));
    assert.equal(result.kind, 'recovered');
    if (result.kind === 'recovered') {
      assert.deepEqual(result.kept, ['edited.md', 'appeared.md']);
    }
    assert.equal(readText(path.join(target, 'written.md')), 'before\n');
    assert.equal(readText(path.join(target, 'edited.md')), 'someone else\n');
    assert.equal(exists(path.join(target, 'added.md')), false);
    assert.equal(readText(path.join(target, 'appeared.md')), 'someone else\n');
    assert.equal(exists(path.join(target, JOURNAL)), false);
  });
});

test('recovery from a v0.1.0 journal, which has no hashes, never replaces a file that differs from its backup', () => {
  withWorkspace((target) => {
    const backup = '.silibot/backups/op';
    const manifestText = readText(path.join(target, '.silibot.json'));
    writeText(path.join(target, backup, 'edited.md'), 'before\n');
    writeText(path.join(target, backup, 'gone.md'), 'before\n');
    writeText(path.join(target, backup, '.silibot.json'), manifestText.replace(/"kitVersion": "[^"]+"/, '"kitVersion": "0.0.1"'));
    writeText(path.join(target, 'edited.md'), 'mine\n');
    writeText(path.join(target, 'AGENTS.md'), 'mine\n');
    writeJson(path.join(target, JOURNAL), {
      opId: 'op',
      backupDir: backup,
      targets: [
        { relPath: 'edited.md', existedBefore: true },
        { relPath: 'gone.md', existedBefore: true },
        { relPath: 'AGENTS.md', existedBefore: false },
      ],
    });
    const res = runCli(['update', '--recover'], { cwd: target });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /Not rolled back.*edited\.md, AGENTS\.md, \.silibot\.json/);
    assert.match(res.stdout, /backups\/op/);
    assert.equal(readText(path.join(target, 'edited.md')), 'mine\n');
    assert.equal(readText(path.join(target, 'AGENTS.md')), 'mine\n');
    assert.equal(readText(path.join(target, 'gone.md')), 'before\n');
    assert.equal(readText(path.join(target, '.silibot.json')), manifestText);
  });
});

/** Interrupt a real update after its last write, so that only the journal is left to clear. */
function interruptUpdate(target: string): { oldAgents: string; oldSha: string } {
  const oldAgents = '# Old kernel\n';
  const oldSha = sha256Text(oldAgents);
  writeText(path.join(target, 'AGENTS.md'), oldAgents);
  setManifest(target, (m) => {
    m.kitVersion = '0.0.1';
    m.managed['AGENTS.md'] = { template: 'managed/root.AGENTS.md', baseSha256: oldSha };
  });
  const ws = new Workspace(target);
  const removeFile = ws.removeFile.bind(ws);
  ws.removeFile = (rel) => {
    if (rel === '.silibot/tmp/in-progress.json') throw new Error('interrupted');
    return removeFile(rel);
  };
  const manifest = ws.readManifest();
  assert.throws(() => applyUpdatePlan(ws, manifest, planUpdate(ws, manifest, null)), /interrupted/);
  assert.notEqual(readText(path.join(target, 'AGENTS.md')), oldAgents);
  return { oldAgents, oldSha };
}

test('recovery rolls back the manifest of an interrupted update', () => {
  withWorkspace((target) => {
    const { oldAgents, oldSha } = interruptUpdate(target);
    const res = runCli(['update', '--recover'], { cwd: target });
    assert.equal(res.status, 0, res.stderr);
    assert.doesNotMatch(res.stdout, /Not rolled back/);
    assert.equal(readText(path.join(target, 'AGENTS.md')), oldAgents);
    const manifest = readManifestFile(path.join(target, '.silibot.json'));
    assert.equal(manifest.kitVersion, '0.0.1');
    assert.equal(manifest.managed['AGENTS.md']?.baseSha256, oldSha);
  });
});

test('recovery keeps a manifest that changed since, except for the baselines of files it rolls back', () => {
  withWorkspace((target) => {
    const { oldAgents, oldSha } = interruptUpdate(target);
    setManifest(target, (m) => { m.bots['later-bot'] = { createdAt: '2026-01-01T00:00:00.000Z' }; });

    const res = runCli(['update', '--recover'], { cwd: target });
    assert.equal(res.status, 0, res.stderr);
    const manifest = readManifestFile(path.join(target, '.silibot.json'));
    assert.ok(manifest.bots['later-bot']);
    assert.equal(manifest.managed['AGENTS.md']?.baseSha256, oldSha);
    assert.equal(readText(path.join(target, 'AGENTS.md')), oldAgents);
    assert.match(runCli(['update', '--check'], { cwd: target }).stdout, /\[safe-update\] AGENTS\.md/);
  });
});

test('recovery treats whitespace edits as edits, and keeps file modes and unknown manifest fields', () => {
  withWorkspace((target) => {
    const { oldAgents } = interruptUpdate(target);
    const agents = path.join(target, 'AGENTS.md');
    const doctorSkill = path.join(target, '.agents/skills/silibot-doctor/SKILL.md');
    const journalFile = path.join(target, JOURNAL);
    const journal = JSON.parse(readText(journalFile)) as { backupDir: string; targets: unknown[] };
    const edited = `${readText(doctorSkill)}\n\n`;
    writeText(path.join(target, journal.backupDir, '.agents/skills/silibot-doctor/SKILL.md'), readText(doctorSkill));
    writeText(doctorSkill, edited);
    journal.targets.push({ relPath: '.agents/skills/silibot-doctor/SKILL.md', existedBefore: true });
    writeJson(journalFile, journal);
    fs.chmodSync(agents, 0o600);
    const manifestFile = path.join(target, '.silibot.json');
    writeJson(manifestFile, { ...readManifestFile(manifestFile), custom: { mine: true } });

    const res = runCli(['update', '--recover'], { cwd: target });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(readText(doctorSkill), edited);
    assert.equal(readText(agents), oldAgents);
    assert.equal(fs.statSync(agents).mode & 0o777, 0o600);
    assert.match(readText(manifestFile), /"mine": true/);
  });
});

test('recovery refuses a workspace that a newer CLI has updated since', () => {
  withWorkspace((target) => {
    interruptUpdate(target);
    setManifest(target, (m) => { m.kitVersion = '999.0.0'; });
    const before = readText(path.join(target, 'AGENTS.md'));
    for (const args of [['update', '--recover'], ['update', '--recover', '--check']]) {
      const res = runCli(args, { cwd: target });
      assert.equal(res.status, 1);
      assert.match(res.stderr, /v999\.0\.0/);
    }
    // Still refused when the manifest is newer and also damaged.
    setManifest(target, (m) => { Object.assign(m, { bots: [] }); });
    assert.match(runCli(['update', '--recover'], { cwd: target }).stderr, /v999\.0\.0/);
    assert.equal(readText(path.join(target, 'AGENTS.md')), before);
    assert.equal(exists(path.join(target, JOURNAL)), true);
  });
});

test('only a lock whose process on this machine has ended is reclaimed', () => {
  withWorkspace((target) => {
    const lock = path.join(target, '.silibot', 'lock');
    const createdAt = '2026-01-01T00:00:00.000Z';
    const pid = deadPid();

    for (const holder of [
      { pid: process.pid, hostname: os.hostname(), createdAt },
      { pid, hostname: 'another-machine', createdAt },
      { pid, createdAt },
    ]) {
      writeJson(lock, holder);
      assert.equal(runCli(['update'], { cwd: target }).status, 1, JSON.stringify(holder));
      assert.equal(exists(lock), true);
    }
    assert.equal(doctorChecks(target, 'lock')[0]?.severity, 'warn');

    writeJson(lock, { pid, hostname: os.hostname(), createdAt });
    assert.equal(doctorChecks(target, 'lock')[0]?.severity, 'warn');
    // Another process is already deciding about this lock, so this one must not touch it.
    const guard = path.join(target, '.silibot', 'tmp', 'lock-reclaim');
    writeText(guard, '');
    assert.equal(runCli(['update'], { cwd: target }).status, 1);
    assert.equal(exists(lock), true);
    fs.rmSync(guard);

    assert.equal(runCli(['update'], { cwd: target }).status, 0);
    assert.equal(exists(lock), false);
  });
});

test('a released lock never removes one that another process now owns', async () => {
  const root = createTempDir();
  try {
    const ws = Workspace.init(root);
    await ws.withLock(() => ws.writeAtomic('.silibot/lock', 'someone else\n'));
    assert.equal(ws.readText('.silibot/lock'), 'someone else\n');
  } finally {
    removeDir(root);
  }
});

test('options and arguments that do not belong to a command are rejected before any write', () => {
  const root = createTempDir();
  try {
    for (const args of [
      ['init', 'ws', '--dry-run'], ['init', 'ws', '--check'], ['init', 'ws', '--accept', 'x'],
      ['init', 'a', 'b'], ['update', 'AGENTS.md'], ['update', '--fix'], ['doctor', '--check'],
      ['doctor', 'extra'], ['archive', 'x', '--dry-run'],
    ]) {
      assert.equal(runCli(args, { cwd: root }).status, 1, args.join(' '));
    }
    assert.deepEqual(fs.readdirSync(root), []);
    assert.match(runCli(['init', '--version'], { cwd: root }).stdout, new RegExp(getKitVersion().replace(/\./g, '\\.')));
    assert.deepEqual(fs.readdirSync(root), []);
  } finally {
    removeDir(root);
  }
});

test('init refuses to nest a workspace but still repairs the enclosing one', () => {
  withWorkspace((target) => {
    for (const args of [['init'], ['init', 'bots/inner'], ['init', path.join(target, 'shared')]]) {
      const res = runCli(args, { cwd: target });
      assert.equal(res.status, 1, args.join(' '));
      assert.match(res.stderr, /cannot be nested/);
    }
    assert.equal(exists(path.join(target, 'sili-bot')), false);
    assert.equal(exists(path.join(target, 'bots', 'inner')), false);
    assert.equal(runCli(['init', '.'], { cwd: target }).status, 0);
  });
});

test('doctor reports missing commits, outdated .gitignore rules, open credential files, and a large BOT.md', () => {
  withWorkspace((target) => {
    assert.equal(doctorChecks(target, 'git-commits').length, 1);
    gitCommitAll(target);
    assert.equal(doctorChecks(target, 'git-commits').length, 0);

    const gitignore = path.join(target, '.gitignore');
    writeText(gitignore, '# mine\n# >>> sili-bot managed >>>\n# <<< sili-bot managed <<<\n');
    assert.equal(doctorChecks(target, 'gitignore')[0]?.severity, 'warn');
    assert.equal(runCli(['doctor', '--fix'], { cwd: target }).status, 0);
    assert.match(readText(gitignore), /^# mine\n[\s\S]*^secrets\/$/m);
    assert.equal(doctorChecks(target, 'gitignore')[0]?.severity, 'ok');

    addBot(target, 'a-bot');
    writeText(path.join(target, 'BOT.md'), 'x'.repeat(16385));
    assert.equal(doctorChecks(target, 'bot-budget')[0]?.path, 'BOT.md');

    if (process.platform !== 'win32') {
      const token = path.join(target, 'bots', 'a-bot', 'secrets', 'site', 'token.txt');
      writeText(token, 'DO-NOT-PRINT\n');
      fs.chmodSync(token, 0o644);
      const [check] = doctorChecks(target, 'secret-permissions');
      assert.match(check?.message ?? '', /bots\/a-bot\/secrets\/site\/token\.txt/);
      assert.doesNotMatch(JSON.stringify(check), /DO-NOT-PRINT/);
      fs.chmodSync(token, 0o600);
      assert.equal(doctorChecks(target, 'secret-permissions').length, 0);
    }
  });
});

test('README install commands pin the released version', () => {
  for (const name of ['README.md', 'README.zh-CN.md']) {
    const pins = readText(path.join(REPO_ROOT, name)).match(/sili-bot@[\w.-]+/g) ?? [];
    assert.ok(pins.length > 0);
    assert.deepEqual([...new Set(pins)], [`sili-bot@${getKitVersion()}`], name);
  }
});
