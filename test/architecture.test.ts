import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { addBot, isBotId, parseBotJson, validateBotId } from '../dist/bots.js';
import {
  BOT_REQUIRED_SUBDIRS,
  BUILTIN_SKILL_NAMES,
  BUILTIN_SKILL_SPECS,
  DOCTOR_REQUIRED_DIRS,
  GITIGNORE_END,
  GITIGNORE_START,
  ROOT_ENV_TEMPLATE,
  SCHEMA_VERSION,
  SENSITIVE_TRACKED_PATTERNS,
  SilibotError,
} from '../dist/constants.js';
import { runDiagnostics } from '../dist/doctor-engine.js';
import { createGitAdapter } from '../dist/git.js';
import { applyManagedGitignore, inspectManagedBlock } from '../dist/gitignore.js';
import {
  createEmptyManifest,
  isSafeRelativeManifestKey,
  parseManifest,
  serializeManifest,
} from '../dist/manifest.js';
import {
  getBlankBotDir,
  readGitignoreBlock,
  readManagedTemplate,
} from '../dist/templates.js';
import {
  applyPlaceholders,
  countLines,
  countWords,
  createUnifiedDiff,
  extractEnvKeys,
  isSha256Hex,
  normalizeRelInput,
  normalizeText,
  sha256Text,
} from '../dist/text.js';
import { planUpdate } from '../dist/update-engine.js';
import { Workspace, assertSafeInsideRoot } from '../dist/workspace.js';
import {
  REPO_ROOT,
  TEMPLATES_DIR,
  createTempDir,
  readText,
  removeDir,
  writeJson,
  writeText,
} from './helpers.js';

const UNSLOP_BANNED_WORDS: readonly string[] = [
  'additionally',
  'crucial',
  'delve',
  'enhance',
  'foster',
  'landscape',
  'pivotal',
  'showcase',
  'testament',
  'underscore',
  'vibrant',
  'substrate',
  'wedge',
  'vector',
  'nexus',
  'primitive',
  'harness',
  'surface',
  'scaffolding',
  'paradigm',
  'ratchet',
  'north star',
  'flywheel',
  'serves as',
  'stands as',
  'boasts',
  'utilize',
  'leverage',
];

function assertNoUnslopViolations(
  label: string,
  text: string,
  extraBannedWords: readonly string[] = [],
): void {
  const withoutComments = text.replace(/<!--[\s\S]*?-->/g, ' ');
  assert.equal(/[—–]/.test(text), false, `${label} must contain no em/en dashes`);
  assert.equal(/(?:->|→)/.test(withoutComments), false, `${label} must contain no arrows`);
  const lower = text.toLowerCase();
  for (const banned of [...UNSLOP_BANNED_WORDS, ...extraBannedWords]) {
    const re = new RegExp(`\\b${banned}\\b`, 'i');
    assert.equal(re.test(lower), false, `${label} contains banned unslop word "${banned}"`);
  }
}

function isSilibotErrorWithCode(err: unknown, code: string): boolean {
  return err instanceof SilibotError && err.code === code;
}

test('managed AGENTS.md and built-in skill templates obey byte budgets and unslop rules', () => {
  const rootAgents = readText(path.join(TEMPLATES_DIR, 'managed', 'root.AGENTS.md'));
  const subAgents = readText(path.join(TEMPLATES_DIR, 'managed', 'sub.AGENTS.md'));

  const rootBytes = Buffer.byteLength(rootAgents, 'utf8');
  const subBytes = Buffer.byteLength(subAgents, 'utf8');

  assert.ok(rootBytes > 0, 'root.AGENTS.md must not be empty');
  assert.ok(subBytes > 0, 'sub.AGENTS.md must not be empty');
  assert.ok(rootBytes <= 6144, `root.AGENTS.md is ${rootBytes} UTF-8 bytes, exceeding 6144-byte budget`);
  assert.ok(subBytes <= 2048, `sub.AGENTS.md is ${subBytes} UTF-8 bytes, exceeding 2048-byte budget`);

  const skillRelPaths: string[] = [];
  for (const name of BUILTIN_SKILL_NAMES) {
    const skillPath = path.join(TEMPLATES_DIR, 'managed', 'skills', name, 'SKILL.md');
    assert.ok(fs.existsSync(skillPath), `Missing built-in skill template: ${skillPath}`);
    const content = readText(skillPath);
    assert.ok(content.startsWith('---\n'), `${name}/SKILL.md must start with YAML frontmatter`);
    assert.match(content, new RegExp(`^name:\\s*${name}$`, 'm'));
    assert.match(content, /^description:\s*.+$/m);
    assert.ok(!content.includes('disable-model-invocation: true'), `${name} should stay model-invocable`);
    skillRelPaths.push(path.join('managed', 'skills', name, 'SKILL.md'));
  }

  const templateMdFiles = [
    'managed/root.AGENTS.md',
    'managed/sub.AGENTS.md',
    ...skillRelPaths,
    'scaffold/BOT.md',
    'scaffold/USER.md',
    'scaffold/TOOLS.md',
    'scaffold/MEMORY.md',
    'scaffold/shared/SITES.md',
    'scaffold/bot-blank/BOT.md',
    'scaffold/bot-blank/MEMORY.md',
    'scaffold/bot-blank/STATUS.md',
  ];

  for (const rel of templateMdFiles) {
    const text = readText(path.join(TEMPLATES_DIR, rel));
    assert.equal(/[\u4e00-\u9fff]/.test(text), false, `${rel} must contain no CJK characters`);
    assertNoUnslopViolations(rel, text);
  }
});

test('README.md and README.zh-CN.md follow bilingual links, CJK bounds, and unslop rules', () => {
  const readmeEnPath = path.join(REPO_ROOT, 'README.md');
  const readmeZhPath = path.join(REPO_ROOT, 'README.zh-CN.md');
  assert.ok(fs.existsSync(readmeEnPath), 'README.md must exist');
  assert.ok(fs.existsSync(readmeZhPath), 'README.zh-CN.md must exist');

  const readmeEn = readText(readmeEnPath);
  const readmeZh = readText(readmeZhPath);
  const zhLink = '[\u7b80\u4f53\u4e2d\u6587](README.zh-CN.md)';
  const enLink = '[English](README.md)';

  assert.ok(readmeEn.includes(zhLink), 'README.md must link to README.zh-CN.md');
  assert.ok(readmeZh.includes(enLink), 'README.zh-CN.md must link back to README.md');

  const readmeEnWithoutLangLink = readmeEn.replace(zhLink, '');
  assert.equal(
    /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(readmeEnWithoutLangLink),
    false,
    'README.md must contain no CJK characters outside the README.zh-CN.md language link',
  );
  assert.equal(/[“”‘’]/.test(readmeEn), false, 'README.md must use straight quotes only');
  assertNoUnslopViolations('README.md', readmeEn, ['features']);

  assert.equal(/[—–]/.test(readmeZh), false, 'README.zh-CN.md must contain no em/en dashes');
  assert.equal(/(?:->|→)/.test(readmeZh), false, 'README.zh-CN.md must contain no arrows');
});

test('Workspace: init, findRoot, open, and SILIBOT_ROOT handling', () => {
  const root = createTempDir();
  const prevEnv = process.env.SILIBOT_ROOT;
  delete process.env.SILIBOT_ROOT;

  try {
    const blockingFile = path.join(root, 'not-a-dir');
    writeText(blockingFile, 'file\n');
    assert.throws(
      () => Workspace.init(blockingFile),
      (err) => isSilibotErrorWithCode(err, 'INVALID_TARGET_DIR'),
    );

    const instanceDir = path.join(root, 'nested', 'ws');
    const ws = Workspace.init(instanceDir);
    assert.equal(ws.hasManifest(), false);
    ws.writeManifest(createEmptyManifest({ kitVersion: '0.1.0' }));
    assert.equal(ws.hasManifest(), true);

    const subDir = ws.ensureDir('bots/alpha/scripts');
    assert.equal(Workspace.findRoot(subDir), ws.rootDir);
    const reopened = Workspace.open(subDir);
    assert.equal(reopened.rootDir, ws.rootDir);
    assert.equal(reopened.readManifest().kitVersion, '0.1.0');

    const outsideDir = path.join(root, 'outside');
    fs.mkdirSync(outsideDir);
    assert.equal(Workspace.findRoot(outsideDir), null);
    assert.throws(
      () => Workspace.open(outsideDir),
      (err) => isSilibotErrorWithCode(err, 'NOT_IN_INSTANCE'),
    );

    process.env.SILIBOT_ROOT = instanceDir;
    assert.equal(Workspace.open(outsideDir).rootDir, ws.rootDir);

    process.env.SILIBOT_ROOT = outsideDir;
    assert.throws(
      () => Workspace.open(instanceDir),
      (err) => isSilibotErrorWithCode(err, 'INVALID_SILIBOT_ROOT'),
    );
  } finally {
    if (prevEnv === undefined) {
      delete process.env.SILIBOT_ROOT;
    } else {
      process.env.SILIBOT_ROOT = prevEnv;
    }
    removeDir(root);
  }
});

test('Workspace: path jail, symlink rejection (including .. traversal & O_NOFOLLOW), atomic writes, and locks', async () => {
  const root = createTempDir();
  try {
    const outsideFile = path.join(root, 'outside.txt');
    writeText(outsideFile, 'SECRET\n');
    const outsideDir = path.join(root, 'outside-dir');
    fs.mkdirSync(outsideDir);

    const ws = Workspace.init(path.join(root, 'ws'));
    ws.writeAtomic('AGENTS.md', 'hello\r\n');
    assert.equal(ws.readText('AGENTS.md'), 'hello\r\n');
    assert.equal(ws.sha256('AGENTS.md'), sha256Text('hello\n'));

    for (const badPath of ['../outside.txt', '/etc/passwd', 'a\0b']) {
      assert.throws(
        () => ws.resolveSafe(badPath),
        (err) => isSilibotErrorWithCode(err, 'PATH_ESCAPE'),
      );
      assert.throws(
        () => ws.exists(badPath),
        (err) => isSilibotErrorWithCode(err, 'PATH_ESCAPE'),
      );
    }

    fs.symlinkSync(outsideFile, path.join(ws.rootDir, 'link.txt'));
    fs.symlinkSync(outsideDir, path.join(ws.rootDir, 'symdir'));

    assert.equal(ws.exists('link.txt'), true);
    assert.equal(ws.isSymlink('link.txt'), true);
    assert.equal(ws.exists('symdir/inside.txt'), false);

    assert.throws(
      () => ws.readText('link.txt'),
      (err) => isSilibotErrorWithCode(err, 'SYMLINK_FORBIDDEN'),
    );
    assert.throws(
      () => ws.writeAtomic('link.txt', 'overwrite'),
      (err) => isSilibotErrorWithCode(err, 'SYMLINK_FORBIDDEN'),
    );
    assert.throws(
      () => ws.removeFile('link.txt'),
      (err) => isSilibotErrorWithCode(err, 'SYMLINK_FORBIDDEN'),
    );
    assert.throws(
      () => ws.resolveSafe('symdir/../AGENTS.md'),
      (err) => isSilibotErrorWithCode(err, 'SYMLINK_FORBIDDEN'),
    );
    assert.throws(
      () => assertSafeInsideRoot(ws.rootDir, 'symdir/file.txt'),
      (err) => isSilibotErrorWithCode(err, 'SYMLINK_FORBIDDEN'),
    );

    ws.writeAtomic('temp/remove-me.txt', 'bye\n');
    assert.equal(ws.removeFile('temp/remove-me.txt'), true);
    assert.equal(ws.removeFile('temp/remove-me.txt'), false);
    assert.throws(
      () => ws.removeFile('temp'),
      (err) => isSilibotErrorWithCode(err, 'EISDIR'),
    );

    await assert.rejects(
      () =>
        ws.withLock(async () => {
          await assert.rejects(
            () => ws.withLock(async () => {}),
            (err) => isSilibotErrorWithCode(err, 'LOCKED'),
          );
          throw new Error('boom inside lock');
        }),
      /boom inside lock/,
    );
    const lockOk = await ws.withLock(() => 'acquired-again');
    assert.equal(lockOk, 'acquired-again');
  } finally {
    removeDir(root);
  }
});

test('Workspace: planGitignoreSync, syncGitignore, copyTree, and bot discovery', () => {
  const root = createTempDir();
  try {
    const ws = Workspace.init(path.join(root, 'ws'));
    const block = readGitignoreBlock();

    const plan1 = ws.planGitignoreSync(block);
    assert.equal(plan1.kind, 'update');
    if (plan1.kind === 'update') {
      assert.equal(plan1.existedBefore, false);
    }
    assert.equal(ws.exists('.gitignore'), false);

    assert.equal(ws.syncGitignore(block), 'created');
    assert.equal(ws.syncGitignore(block), 'skipped');

    ws.writeAtomic('.gitignore', '# top\n# >>> sili-bot managed >>>\n');
    assert.equal(ws.planGitignoreSync(block).kind, 'corrupt');
    assert.throws(
      () => ws.syncGitignore(block),
      (err) => isSilibotErrorWithCode(err, 'CORRUPT_GITIGNORE'),
    );

    ws.ensureDir('bots/AlphaBot');
    ws.ensureDir('bots/beta-bot');
    assert.equal(ws.hasCaseInsensitiveEntry('bots', 'alphabot'), 'AlphaBot');
    assert.equal(ws.hasCaseInsensitiveEntry('bots', 'AlphaBot'), 'AlphaBot');
    assert.deepEqual(ws.listBotDirs(), ['AlphaBot', 'beta-bot']);
    assert.deepEqual(ws.listUnregisteredBotDirs({ bots: { 'beta-bot': {} } }), ['AlphaBot']);
  } finally {
    removeDir(root);
  }
});

test('Manifest boundary parser validates schemaVersion, keys, and prototype pollution guards', () => {
  const empty = createEmptyManifest({ kitVersion: '0.1.0' });
  const parsed = parseManifest(serializeManifest(empty));
  assert.deepEqual(parsed, empty);

  assert.equal(isSafeRelativeManifestKey('AGENTS.md'), true);
  assert.equal(isSafeRelativeManifestKey('bots/alpha-bot/AGENTS.md'), true);
  for (const bad of ['', '../x', '/abs', 'a\\b', 'C:foo', 'a/', 'a//b', '.', '__proto__', 'bots/constructor/x']) {
    assert.equal(isSafeRelativeManifestKey(bad), false, `Expected unsafe key rejected: ${bad}`);
  }

  assert.throws(
    () => parseManifest('{not json'),
    (err) => isSilibotErrorWithCode(err, 'CORRUPT_MANIFEST'),
  );
  assert.throws(
    () => parseManifest(JSON.stringify({ ...empty, schemaVersion: SCHEMA_VERSION + 1 })),
    (err) => isSilibotErrorWithCode(err, 'UNSUPPORTED_SCHEMA'),
  );
  assert.throws(
    () => parseManifest(JSON.stringify({ ...empty, schemaVersion: 0 })),
    (err) => isSilibotErrorWithCode(err, 'CORRUPT_MANIFEST'),
  );
  assert.throws(
    () => parseManifest('{"schemaVersion":1,"kitVersion":"0.1.0","managed":{"__proto__":{}},"bots":{}}'),
    (err) => isSilibotErrorWithCode(err, 'CORRUPT_MANIFEST'),
  );
  assert.throws(
    () => parseManifest(JSON.stringify({ ...empty, bots: { 'nested/bot': {} } })),
    (err) => isSilibotErrorWithCode(err, 'CORRUPT_MANIFEST'),
  );
});

test('Gitignore pure parser handles missing, valid, corrupt, and user-rule preservation', () => {
  assert.deepEqual(inspectManagedBlock('# user only\n'), { kind: 'missing' });
  assert.equal(
    inspectManagedBlock(`${GITIGNORE_START}\n.env\n${GITIGNORE_END}\n`).kind,
    'valid',
  );
  assert.equal(inspectManagedBlock(`${GITIGNORE_START}\n.env\n`).kind, 'corrupt');
  assert.equal(inspectManagedBlock(`${GITIGNORE_END}\n`).kind, 'corrupt');
  assert.equal(inspectManagedBlock(`${GITIGNORE_END}\n${GITIGNORE_START}\n`).kind, 'corrupt');
  assert.equal(
    inspectManagedBlock(`${GITIGNORE_START}\n${GITIGNORE_START}\n${GITIGNORE_END}\n`).kind,
    'corrupt',
  );

  const existing = '# top\nnode_modules/\n\n' + GITIGNORE_START + '\nold\n' + GITIGNORE_END + '\n# bottom\n';
  const applied = applyManagedGitignore(existing, '.env\n.silibot/backups/\n');
  assert.equal(applied.kind, 'ok');
  if (applied.kind === 'ok') {
    assert.equal(applied.changed, true);
    assert.ok(applied.content.includes('node_modules/'));
    assert.ok(applied.content.includes('# bottom'));
    assert.ok(!applied.content.includes('\nold\n'));

    const idempotent = applyManagedGitignore(
      applied.content.replace(/\n/g, '\r\n'),
      '.env\n.silibot/backups/\n',
    );
    assert.equal(idempotent.kind, 'ok');
    if (idempotent.kind === 'ok') {
      assert.equal(idempotent.changed, false);
    }
  }

  const corrupt = applyManagedGitignore(`${GITIGNORE_START}\n`, '.env\n');
  assert.equal(corrupt.kind, 'corrupt');
});

test('Git adapter handles -z renames/copies, symlinked .git, missing git, and case-insensitive leak patterns', () => {
  const root = createTempDir();
  try {
    const noGitDir = path.join(root, 'no-git');
    fs.mkdirSync(noGitDir);
    const noGit = createGitAdapter(noGitDir, {
      runGit: () => ({ status: 1, stdout: '', stderr: 'git missing', error: new Error('ENOENT') }),
    });
    assert.equal(noGit.hasGitDir(), false);
    assert.equal(noGit.hasHead(), false);
    assert.deepEqual(noGit.getDirtyFiles(['AGENTS.md']), []);
    assert.equal(noGit.listTrackedFiles().ok, false);
    assert.deepEqual(noGit.init(), { status: 'unavailable', reason: 'ENOENT' });

    const symGitDir = path.join(root, 'sym-git');
    fs.mkdirSync(symGitDir);
    fs.symlinkSync(noGitDir, path.join(symGitDir, '.git'));
    const symGit = createGitAdapter(symGitDir);
    assert.equal(symGit.hasGitDir(), false);
    assert.equal(symGit.init().status, 'unavailable');

    const repoDir = path.join(root, 'repo');
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    const calls: string[][] = [];
    const mockGit = createGitAdapter(repoDir, {
      runGit: (args) => {
        calls.push(args);
        if (args[0] === 'rev-parse') return { status: 0, stdout: 'abc123\n', stderr: '' };
        if (args[0] === 'status') {
          return {
            status: 0,
            stdout:
              'R  AGENTS.md\0MM fake-orig.md\0' +
              'C  .gitattributes\0orig.gitattributes\0' +
              '?? untracked.txt\0' +
              ' M bots/alpha-bot/AGENTS.md\0',
            stderr: '',
          };
        }
        if (args[0] === 'ls-files') {
          return { status: 0, stdout: 'AGENTS.md\0bots\\alpha-bot\\.ENV\0', stderr: '' };
        }
        return { status: 0, stdout: '', stderr: '' };
      },
    });

    assert.equal(mockGit.hasGitDir(), true);
    assert.equal(mockGit.hasHead(), true);
    assert.deepEqual(mockGit.init(), { status: 'existing' });
    assert.deepEqual(mockGit.getDirtyFiles(['AGENTS.md', '.gitattributes', 'bots/alpha-bot/AGENTS.md']), [
      { code: 'R ', relPath: 'AGENTS.md' },
      { code: 'C ', relPath: '.gitattributes' },
      { code: ' M', relPath: 'bots/alpha-bot/AGENTS.md' },
    ]);
    assert.ok(calls.some((c) => c[0] === 'status' && c.includes('-z')));

    const tracked = mockGit.listTrackedFiles();
    assert.deepEqual(tracked, { ok: true, files: ['AGENTS.md', 'bots/alpha-bot/.ENV'] });
    assert.equal(
      SENSITIVE_TRACKED_PATTERNS.some((p) => p.test('bots/alpha-bot/.ENV')),
      true,
    );
  } finally {
    removeDir(root);
  }
});

test('Bots & templates: validateBotId, isBotId, parseBotJson, template jailing, and addBot modes', () => {
  const root = createTempDir();
  try {
    assert.equal(validateBotId('alpha-bot').ok, true);
    assert.equal(isBotId('alpha-bot'), true);
    for (const bad of ['', '../x', 'a/b', 'Upper', '1bot', 'con', 'main', 'shared', 'all']) {
      assert.equal(validateBotId(bad).ok, false, `Expected invalid botId: ${bad}`);
      assert.equal(isBotId(bad), false, `Expected isBotId false: ${bad}`);
    }

    assert.equal(parseBotJson('{bad json').ok, false);
    assert.equal(parseBotJson('[]').ok, false);
    assert.equal(parseBotJson('{"id":123}', 'alpha').ok, false);
    assert.equal(parseBotJson('{"id":"beta"}', 'alpha').ok, false);
    assert.deepEqual(
      parseBotJson('{"id":"alpha","description":"Alpha","requiredEnv":["KEY_A",123]}', 'alpha'),
      {
        ok: true,
        data: { id: 'alpha', description: 'Alpha', requiredEnv: ['KEY_A'] },
      },
    );

    assert.throws(
      () => readManagedTemplate('../package.json'),
      (err) => isSilibotErrorWithCode(err, 'PATH_ESCAPE'),
    );
    assert.ok(fs.existsSync(getBlankBotDir()));

    const ws = Workspace.init(path.join(root, 'ws'));
    const manifest = createEmptyManifest({ kitVersion: '0.1.0' });

    const blankRes = addBot(ws, manifest, {
      botId: 'alpha-bot',
      source: { kind: 'blank' },
      description: 'Alpha',
    });
    assert.equal(blankRes.mode, 'blank');
    for (const sub of BOT_REQUIRED_SUBDIRS) {
      assert.equal(ws.exists(`bots/alpha-bot/${sub}`), true);
    }

    ws.writeAtomic('bots/alpha-bot/.env', 'SECRET=123\n');
    ws.writeAtomic('bots/alpha-bot/MEMORY.md', 'PRIVATE\n');
    ws.writeAtomic('bots/alpha-bot/data/cache.db', 'binary');
    ws.writeAtomic('bots/alpha-bot/scripts/custom.mjs', 'console.log(1);\n', { mode: 0o755 });

    const cloneRes = addBot(ws, manifest, {
      botId: 'alpha-clone',
      source: { kind: 'clone', sourceBotId: 'alpha-bot' },
    });
    assert.equal(cloneRes.mode, 'clone');
    assert.equal(ws.exists('bots/alpha-clone/.env'), false);
    assert.equal(ws.exists('bots/alpha-clone/data/cache.db'), false);
    assert.equal(ws.readText('bots/alpha-clone/MEMORY.md').includes('PRIVATE'), false);
    assert.equal(ws.readText('bots/alpha-clone/scripts/custom.mjs'), 'console.log(1);\n');
    assert.ok((ws.stat('bots/alpha-clone/scripts/custom.mjs').mode & 0o111) !== 0);

    assert.throws(
      () => addBot(ws, manifest, { botId: 'alpha-bot', source: { kind: 'blank' } }),
      (err) => isSilibotErrorWithCode(err, 'BOT_EXISTS'),
    );
    ws.ensureDir('bots/untracked-bot');
    assert.throws(
      () => addBot(ws, manifest, { botId: 'untracked-bot', source: { kind: 'blank' } }),
      (err) => isSilibotErrorWithCode(err, 'UNTRACKED_DIR_EXISTS'),
    );
    assert.throws(
      () => addBot(ws, manifest, { botId: 'missing-clone', source: { kind: 'clone', sourceBotId: 'nope' } }),
      (err) => isSilibotErrorWithCode(err, 'CLONE_SOURCE_MISSING'),
    );

    writeJson(path.join(ws.rootDir, '.silibot.json'), manifest);
    assert.equal(ws.readManifest().bots['alpha-clone']?.clonedFrom, 'alpha-bot');
  } finally {
    removeDir(root);
  }
});

test('Text helpers, word/line counters, and LCS unified diff handle normalization, env keys, placeholders, and hunks', () => {
  assert.equal(isSha256Hex('a'.repeat(64)), true);
  assert.equal(isSha256Hex('A'.repeat(64)), false);
  assert.equal(isSha256Hex('short'), false);
  assert.equal(normalizeText('a\r\nb\n\n'), 'a\nb\n');
  assert.equal(normalizeText(''), '');
  assert.equal(countLines(''), 0);
  assert.equal(countLines('one'), 1);
  assert.equal(countLines('one\ntwo\n'), 2);
  assert.equal(countLines(Array.from({ length: 150 }, (_, i) => `L${i}`).join('\r\n') + '\r\n'), 150);
  assert.equal(countWords('<!-- ignore me -->Hello world\n'), 2);
  // Verify Latin tokens and CJK ideographs (\u4f60\u597d) while ignoring HTML comments.
  assert.equal(countWords('\u4f60\u597d world self-hosted <!-- skip 123 --> end'), 5);
  assert.equal(normalizeRelInput('  .\\bots\\alpha\\AGENTS.md  '), 'bots/alpha/AGENTS.md');
  assert.equal(normalizeRelInput('./AGENTS.md'), 'AGENTS.md');
  assert.equal(applyPlaceholders('{{A}} {{B}}', { A: 'x', '{{B}}': 'y' }), 'x y');
  assert.deepEqual([...extractEnvKeys('export API_KEY=1\n# COMMENT=2\nTOKEN=abc\n')], ['API_KEY', 'TOKEN']);

  assert.equal(createUnifiedDiff('AGENTS.md', 'a\r\nb\r\n', 'a\nb\n'), '');
  const diff = createUnifiedDiff(
    'AGENTS.md',
    'line1\nline2\nline3\nline4\nline5\n',
    'line1\nline2-edited\nline3\nline4\nline5\nline6\n',
  );
  assert.ok(diff.startsWith('--- a/AGENTS.md\n+++ b/AGENTS.md\n'));
  assert.ok(diff.includes('-line2\n+line2-edited\n'));
  assert.ok(diff.includes('+line6\n'));
});

test('planUpdate seam evaluates 3-way SHAs, newEnvKeys, dirty git targets, and performs zero writes', () => {
  const root = createTempDir();
  try {
    const ws = Workspace.init(path.join(root, 'ws'));
    const manifest = createEmptyManifest({ kitVersion: '0.0.1' });

    const oldEnv = 'OLD_KEY=1\n';
    ws.writeAtomic(ROOT_ENV_TEMPLATE, oldEnv);
    manifest.managed[ROOT_ENV_TEMPLATE] = {
      template: 'managed/env.silibot.example',
      baseSha256: sha256Text(oldEnv),
    };

    const upstreamGitattr = readManagedTemplate('managed/gitattributes');
    ws.writeAtomic('.gitattributes', upstreamGitattr.content);
    manifest.managed['.gitattributes'] = {
      template: 'managed/gitattributes',
      baseSha256: '0'.repeat(64),
    };

    ws.writeAtomic('AGENTS.md', '# user customized\n');
    manifest.managed['AGENTS.md'] = {
      template: 'managed/root.AGENTS.md',
      baseSha256: '1'.repeat(64),
    };

    manifest.managed['bots/ghost/AGENTS.md'] = {
      template: 'managed/sub.AGENTS.md',
      baseSha256: '2'.repeat(64),
    };

    ws.ensureDir('bots/untracked-helper');
    ws.writeManifest(manifest);

    fs.mkdirSync(path.join(ws.rootDir, '.git'));
    const git = createGitAdapter(ws.rootDir, {
      runGit: (args) => {
        if (args[0] === 'rev-parse') return { status: 0, stdout: 'deadbeef\n', stderr: '' };
        if (args[0] === 'status') {
          return {
            status: 0,
            stdout: ` M ${ROOT_ENV_TEMPLATE}\0 M AGENTS.md\0`,
            stderr: '',
          };
        }
        return { status: 0, stdout: '', stderr: '' };
      },
    });

    const plan = planUpdate(ws, manifest, git, {
      acceptSet: new Set(['./AGENTS.md']),
      restoreMissing: false,
    });

    assert.deepEqual(plan.upToDate, ['.gitattributes']);
    assert.deepEqual(plan.manifestShaRefreshes, [
      {
        relPath: '.gitattributes',
        template: 'managed/gitattributes',
        newSha: upstreamGitattr.sha256,
      },
    ]);
    assert.equal(plan.conflicts.length, 0);
    assert.deepEqual(plan.missingFiles, [
      { relPath: 'bots/ghost/AGENTS.md', template: 'managed/sub.AGENTS.md' },
    ]);
    assert.deepEqual(
      plan.actions.map((a) => [a.relPath, a.kind]),
      [
        [ROOT_ENV_TEMPLATE, 'safe-update'],
        ['AGENTS.md', 'accepted-overwrite'],
        ...BUILTIN_SKILL_SPECS.map((spec): [string, string] => [spec.relPath, 'add-managed']),
        ['.gitignore', 'gitignore-update'],
      ],
    );
    assert.ok(plan.newEnvKeys.length > 0, 'Should report new env keys from upstream template');
    assert.ok(
      plan.warnings.some((w) => w.includes('untracked-helper')),
      'Should warn on unregistered bot directory',
    );
    assert.ok(
      plan.warnings.some((w) => w.includes(ROOT_ENV_TEMPLATE)),
      'Should warn about dirty safe-update target',
    );
    assert.ok(
      !plan.warnings.some((w) => w.includes(`'AGENTS.md' has uncommitted`)),
      'Accepted targets should not emit dirty warning',
    );
    assert.equal(ws.exists('.silibot'), false, 'planUpdate must perform zero filesystem writes');

    const restorePlan = planUpdate(ws, manifest, git, { restoreMissing: true });
    assert.ok(
      restorePlan.actions.some(
        (a) => a.relPath === 'bots/ghost/AGENTS.md' && a.kind === 'restore-missing',
      ),
    );
    assert.equal(restorePlan.conflicts.length, 1);
    assert.equal(restorePlan.conflicts[0]?.relPath, 'AGENTS.md');
  } finally {
    removeDir(root);
  }
});

test('runDiagnostics seam checks injected git leaks, homeDir ceiling, and --fix behavior', () => {
  const root = createTempDir();
  try {
    const fakeHome = path.join(root, 'home');
    const ws = Workspace.init(path.join(fakeHome, 'projects', 'ws'));
    const manifest = createEmptyManifest({ kitVersion: '0.1.0' });

    const rootAgents = readManagedTemplate('managed/root.AGENTS.md');
    ws.writeAtomic('AGENTS.md', rootAgents.content);
    manifest.managed['AGENTS.md'] = {
      template: 'managed/root.AGENTS.md',
      baseSha256: rootAgents.sha256,
    };
    addBot(ws, manifest, { botId: 'alpha-bot', source: { kind: 'blank' } });
    ws.removeFile('.gitignore');
    ws.writeManifest(manifest);

    writeText(path.join(root, 'CLAUDE.md'), '# Outside homeDir\n');
    writeText(path.join(fakeHome, 'CLAUDE.md'), '# Top-level home CLAUDE.md\n');
    writeText(path.join(fakeHome, '.claude', 'CLAUDE.md'), '# Top-level home .claude/CLAUDE.md\n');
    writeText(path.join(fakeHome, 'projects', 'CLAUDE.md'), '# Intermediate ancestor CLAUDE.md\n');

    fs.mkdirSync(path.join(ws.rootDir, '.git'));
    const git = createGitAdapter(ws.rootDir, {
      runGit: (args) => {
        if (args[0] === 'ls-files') {
          return { status: 0, stdout: 'AGENTS.md\0bots/alpha-bot/.ENV\0', stderr: '' };
        }
        return { status: 0, stdout: '', stderr: '' };
      },
    });

    const diag1 = runDiagnostics(ws, manifest, git, { fix: false, homeDir: fakeHome });
    assert.equal(diag1.ok, false);
    assert.ok(
      diag1.checks.some(
        (c) =>
          c.id === 'claude-conflict' &&
          c.severity === 'warn' &&
          c.path === path.join(fakeHome, 'projects', 'CLAUDE.md'),
      ),
      'Must warn on intermediate ancestor CLAUDE.md between workspace and homeDir',
    );
    assert.ok(
      !diag1.checks.some((c) => c.path === path.join(fakeHome, 'CLAUDE.md')),
      'Must ignore top-level homeDir CLAUDE.md',
    );
    assert.ok(
      !diag1.checks.some((c) => c.path === path.join(fakeHome, '.claude', 'CLAUDE.md')),
      'Must ignore top-level homeDir .claude/CLAUDE.md',
    );
    assert.ok(
      !diag1.checks.some((c) => c.path === path.join(root, 'CLAUDE.md')),
      'Must stop ancestor CLAUDE.md walk before homeDir',
    );
    assert.ok(
      diag1.checks.some(
        (c) => c.id === 'sensitive-tracked' && c.severity === 'error' && c.path === 'bots/alpha-bot/.ENV',
      ),
    );
    assert.ok(diag1.checks.some((c) => c.id === 'gitignore' && c.severity === 'warn'));
    assert.ok(diag1.checks.some((c) => c.id === 'required-dirs' && c.severity === 'warn'));

    const diagFixed = runDiagnostics(ws, manifest, git, { fix: true, homeDir: fakeHome });
    assert.ok(diagFixed.summary.fixed >= DOCTOR_REQUIRED_DIRS.length);
    assert.equal(ws.exists('.gitignore'), true);
    for (const reqDir of DOCTOR_REQUIRED_DIRS) {
      assert.equal(ws.exists(reqDir), true, `Expected ${reqDir} to be created by --fix`);
    }
  } finally {
    removeDir(root);
  }
});
