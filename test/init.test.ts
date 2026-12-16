import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { BUILTIN_SKILL_SPECS } from '../dist/constants.js';
import {
  TEMPLATES_DIR,
  createTempDir,
  exists,
  initInstance,
  readBotJsonFile,
  readManifestFile,
  readText,
  removeDir,
  runCli,
  sha256Text,
  writeText,
} from './helpers.js';

test('1. init on empty directory creates full structure, manifest, git, managed & scaffold files, built-in skills, and gitignore block', () => {
  const root = createTempDir();
  try {
    const target = path.join(root, 'custom-bots');
    const res = runCli(['init', target], { cwd: root });
    assert.equal(res.status, 0, `init failed:\n${res.stdout}\n${res.stderr}`);

    for (const rel of [
      '.silibot.json',
      '.git',
      '.gitignore',
      '.gitattributes',
      '.env.silibot.example',
      'AGENTS.md',
      'BOT.md',
      'USER.md',
      'TOOLS.md',
      'MEMORY.md',
      'shared/SITES.md',
      'shared/scripts',
      'memory/daily',
      'memory/topics',
      '.agents/skills',
      '.claude/skills',
      'bots',
    ]) {
      assert.ok(exists(path.join(target, rel)), `Expected ${rel} to exist`);
    }

    const manifest = readManifestFile(path.join(target, '.silibot.json'));
    assert.equal(manifest.schemaVersion, 1);
    assert.equal(typeof manifest.kitVersion, 'string');
    assert.ok(manifest.managed['AGENTS.md']);
    assert.equal(manifest.managed['AGENTS.md'].template, 'managed/root.AGENTS.md');
    assert.equal(
      manifest.managed['AGENTS.md'].baseSha256,
      sha256Text(readText(path.join(TEMPLATES_DIR, 'managed/root.AGENTS.md'))),
    );
    assert.ok(manifest.managed['.gitattributes']);
    assert.ok(manifest.managed['.env.silibot.example']);
    assert.equal(exists(path.join(target, 'BOOTSTRAP.md')), false, 'BOOTSTRAP.md must not be created');
    assert.ok(readText(path.join(target, 'BOT.md')).includes('## Soul'));
    assert.deepEqual(manifest.bots, {});

    assert.equal(BUILTIN_SKILL_SPECS.length, 6);
    for (const spec of BUILTIN_SKILL_SPECS) {
      const fullPath = path.join(target, spec.relPath);
      assert.ok(exists(fullPath), `Expected built-in skill ${spec.relPath} to exist`);
      assert.equal(fs.lstatSync(fullPath).isSymbolicLink(), false, `${spec.relPath} must not be a symlink`);
      assert.equal(fs.lstatSync(fullPath).isFile(), true, `${spec.relPath} must be a regular file`);
      assert.ok(manifest.managed[spec.relPath], `Expected ${spec.relPath} registered in manifest.managed`);
      assert.equal(manifest.managed[spec.relPath]?.template, spec.template);
      assert.equal(
        manifest.managed[spec.relPath]?.baseSha256,
        sha256Text(readText(path.join(TEMPLATES_DIR, spec.template))),
      );
    }

    const gitignore = readText(path.join(target, '.gitignore'));
    assert.ok(gitignore.includes('# >>> sili-bot managed >>>'));
    assert.ok(gitignore.includes('# <<< sili-bot managed <<<'));
    assert.ok(gitignore.includes('.env'));
    assert.ok(gitignore.includes('.silibot/backups/'));
  } finally {
    removeDir(root);
  }
});

test('1b. init defaults to ./sili-bot, supports custom dir and ".", rejects deprecated commands and invalid flag combos', () => {
  const defaultRoot = createTempDir();
  const customRoot = createTempDir();
  const dotRoot = createTempDir();
  try {
    const defaultRes = runCli(['init'], { cwd: defaultRoot });
    assert.equal(
      defaultRes.status,
      0,
      `default init failed:\n${defaultRes.stdout}\n${defaultRes.stderr}`,
    );
    const defaultTarget = path.join(defaultRoot, 'sili-bot');
    for (const rel of ['.silibot.json', 'AGENTS.md', 'BOT.md', 'USER.md', 'MEMORY.md', '.gitignore', '.git', 'bots']) {
      assert.ok(exists(path.join(defaultTarget, rel)), `Expected ${rel} inside ./sili-bot`);
    }
    assert.ok(!exists(path.join(defaultRoot, '.silibot.json')), 'Must not write .silibot.json directly in cwd');
    assert.ok(!exists(path.join(defaultRoot, 'AGENTS.md')), 'Must not write AGENTS.md directly in cwd');
    assert.ok(!exists(path.join(defaultRoot, 'BOT.md')), 'Must not write BOT.md directly in cwd');
    assert.ok(defaultRes.stdout.includes('cd sili-bot'), 'Next steps should hint cd sili-bot');

    for (const removedCmd of [['setup'], ['add', 'alpha-bot']]) {
      const removedRes = runCli(removedCmd, { cwd: defaultTarget });
      assert.notEqual(removedRes.status, 0, `Removed command "${removedCmd[0]}" must be rejected`);
      assert.ok(
        (removedRes.stdout + removedRes.stderr).toLowerCase().includes('unknown command'),
        `Expected unknown command error for ${removedCmd[0]}`,
      );
    }

    for (const badFlags of [
      ['init', 'ws-a', '--clone', 'other'],
      ['init', 'ws-b', '--description', 'desc without bot'],
      ['init', '--bot', 'alpha-bot', '--no-git'],
      ['init', '--bot', 'alpha-bot', 'extra-dir'],
      ['init', 'dir1', 'dir2'],
    ]) {
      const badRes = runCli(badFlags, { cwd: defaultTarget });
      assert.notEqual(badRes.status, 0, `Expected failure for flags: ${badFlags.join(' ')}`);
    }

    const customRes = runCli(['init', 'custom-workspace'], { cwd: customRoot });
    assert.equal(
      customRes.status,
      0,
      `custom init failed:\n${customRes.stdout}\n${customRes.stderr}`,
    );
    const customTarget = path.join(customRoot, 'custom-workspace');
    assert.ok(exists(path.join(customTarget, '.silibot.json')));
    assert.ok(exists(path.join(customTarget, 'AGENTS.md')));
    assert.ok(exists(path.join(customTarget, 'BOT.md')));
    assert.ok(!exists(path.join(customRoot, 'sili-bot')));
    assert.ok(!exists(path.join(customRoot, '.silibot.json')));
    assert.ok(customRes.stdout.includes('cd custom-workspace'), 'Next steps should hint cd custom-workspace');

    const dotRes = runCli(['init', '.'], { cwd: dotRoot });
    assert.equal(dotRes.status, 0, `dot init failed:\n${dotRes.stdout}\n${dotRes.stderr}`);
    assert.ok(exists(path.join(dotRoot, '.silibot.json')));
    assert.ok(exists(path.join(dotRoot, 'AGENTS.md')));
    assert.ok(exists(path.join(dotRoot, 'BOT.md')));
    assert.ok(!exists(path.join(dotRoot, 'sili-bot')), 'init . must not create nested sili-bot dir');
    assert.ok(!dotRes.stdout.includes('Enter your workspace: cd'), 'init . should not prompt cd');

    const helpRes = runCli(['--help'], { cwd: defaultRoot });
    assert.equal(helpRes.status, 0);
    assert.ok(helpRes.stdout.includes('init [targetDir] [--no-git]  (default: ./sili-bot)'));
    assert.ok(helpRes.stdout.includes('init --bot <bot-id>'));
    assert.ok(!helpRes.stdout.includes('silibot setup'));
    assert.ok(!helpRes.stdout.includes('silibot add'));

    const initHelpRes = runCli(['init', '--help'], { cwd: defaultRoot });
    assert.equal(initHelpRes.status, 0);
    assert.ok(initHelpRes.stdout.includes('init [targetDir] [--no-git]  (default: ./sili-bot)'));
    assert.ok(initHelpRes.stdout.includes('init --bot <bot-id>'));
  } finally {
    removeDir(defaultRoot);
    removeDir(customRoot);
    removeDir(dotRoot);
  }
});

test('2. repeat init is idempotent and NEVER modifies existing user edits in BOT.md, USER.md, MEMORY.md', () => {
  const root = createTempDir();
  try {
    const target = path.join(root, 'workspace');
    initInstance(target);

    const customBot = '# My Custom Main Bot\nKeep this untouched!\n';
    const customUser = '# Custom Operator Profile\nTimezone: Asia/Shanghai\n';
    const customMemory = '## Lessons\n- Always preserve user memory.\n';

    writeText(path.join(target, 'BOT.md'), customBot);
    writeText(path.join(target, 'USER.md'), customUser);
    writeText(path.join(target, 'MEMORY.md'), customMemory);

    const res = runCli(['init', target], { cwd: root });
    assert.equal(res.status, 0, `repeat init failed:\n${res.stdout}\n${res.stderr}`);

    assert.equal(readText(path.join(target, 'BOT.md')), customBot);
    assert.equal(readText(path.join(target, 'USER.md')), customUser);
    assert.equal(readText(path.join(target, 'MEMORY.md')), customMemory);
  } finally {
    removeDir(root);
  }
});

test('3. init on non-empty directory with pre-existing AGENTS.md or custom skill does NOT silently overwrite it', () => {
  const root = createTempDir();
  try {
    const target = path.join(root, 'existing');
    const preexistingAgents = '# Existing User AGENTS.md\nCustom instructions that must survive.\n';
    const preexistingSkill = '# Custom local silibot-doctor\nUser version.\n';
    writeText(path.join(target, 'AGENTS.md'), preexistingAgents);
    writeText(path.join(target, '.agents/skills/silibot-doctor/SKILL.md'), preexistingSkill);

    const res = runCli(['init', target], { cwd: root });
    assert.equal(res.status, 0, `init on non-empty dir failed:\n${res.stdout}\n${res.stderr}`);

    assert.equal(
      readText(path.join(target, 'AGENTS.md')),
      preexistingAgents,
      'Pre-existing AGENTS.md must not be silently overwritten',
    );
    assert.equal(
      readText(path.join(target, '.agents/skills/silibot-doctor/SKILL.md')),
      preexistingSkill,
      'Pre-existing skill file must not be silently overwritten',
    );
    assert.ok(exists(path.join(target, '.silibot.json')), 'Manifest should be initialized');
    assert.ok(exists(path.join(target, 'BOT.md')), 'Missing scaffold files should still be created');
  } finally {
    removeDir(root);
  }
});

test('4. init --bot works from root and subdirectory, validates bot IDs, rejects collisions and untracked directories', () => {
  const root = createTempDir();
  try {
    const target = path.join(root, 'workspace');
    initInstance(target);

    const addAlpha = runCli(['init', '--bot', 'alpha-bot', '--description', 'Alpha helper'], { cwd: target });
    assert.equal(addAlpha.status, 0, `init --bot alpha-bot failed:\n${addAlpha.stdout}\n${addAlpha.stderr}`);
    assert.ok(exists(path.join(target, 'bots/alpha-bot/AGENTS.md')));
    assert.ok(exists(path.join(target, 'bots/alpha-bot/bot.json')));
    assert.equal(exists(path.join(target, 'bots/alpha-bot/BOOTSTRAP.md')), false);
    assert.ok(readText(path.join(target, 'bots/alpha-bot/BOT.md')).includes('## Soul'));
    assert.equal(readBotJsonFile(path.join(target, 'bots/alpha-bot/bot.json')).id, 'alpha-bot');

    const subCwd = path.join(target, 'bots', 'alpha-bot');
    const addBeta = runCli(['init', '--bot', 'beta-bot'], { cwd: subCwd });
    assert.equal(addBeta.status, 0, `init --bot beta-bot from subdir failed:\n${addBeta.stdout}\n${addBeta.stderr}`);
    assert.ok(exists(path.join(target, 'bots/beta-bot/AGENTS.md')));

    const manifest = readManifestFile(path.join(target, '.silibot.json'));
    assert.ok(manifest.bots['alpha-bot']);
    assert.ok(manifest.bots['beta-bot']);
    assert.ok(manifest.managed['bots/beta-bot/AGENTS.md']);

    const invalidIds = [
      '',
      '../escape',
      'foo/bar',
      'foo\\bar',
      'UpperBot',
      '1starts-with-digit',
      'con',
      'nul',
      'aux',
      'prn',
      'com1',
      'lpt1',
      'main',
      'root',
      'shared',
      'blank',
      'all',
    ];
    for (const badId of invalidIds) {
      const res = runCli(['init', `--bot=${badId}`], { cwd: target });
      assert.notEqual(res.status, 0, `Expected invalid bot id "${badId}" to be rejected`);
    }

    const dupRes = runCli(['init', '--bot', 'alpha-bot'], { cwd: target });
    assert.notEqual(dupRes.status, 0, 'Duplicate bot id must fail');

    fs.mkdirSync(path.join(target, 'bots', 'CamelBot'), { recursive: true });
    writeText(path.join(target, 'bots', 'CamelBot', 'notes.txt'), 'existing data\n');
    const caseRes = runCli(['init', '--bot', 'camelbot'], { cwd: target });
    assert.notEqual(caseRes.status, 0, 'Case-insensitive collision must be rejected');

    const untrackedDir = path.join(target, 'bots', 'untracked-foo');
    writeText(path.join(untrackedDir, 'README.txt'), 'handcrafted folder\n');
    const adoptRes = runCli(['init', '--bot', 'untracked-foo'], { cwd: target });
    assert.notEqual(adoptRes.status, 0, 'Must refuse to adopt existing untracked bots/untracked-foo/');
    assert.ok(!exists(path.join(untrackedDir, 'AGENTS.md')), 'Untracked dir must not be modified');
    assert.equal(readText(path.join(untrackedDir, 'README.txt')), 'handcrafted folder\n');
  } finally {
    removeDir(root);
  }
});

test('5. init --bot <new> --clone <old> copies BOT.md and scripts/ while excluding MEMORY.md, STATUS.md, memory/, data/, .env', () => {
  const root = createTempDir();
  try {
    const target = path.join(root, 'workspace');
    initInstance(target);
    const addSrc = runCli(['init', '--bot', 'alpha-bot', '--description', 'Source bot'], { cwd: target });
    assert.equal(addSrc.status, 0, `init --bot alpha-bot failed:\n${addSrc.stdout}\n${addSrc.stderr}`);

    const srcDir = path.join(target, 'bots', 'alpha-bot');
    const customSop = '# Custom Bot SOP\nSummarize key items clearly.\n';
    const customScript = '#!/usr/bin/env node\nconsole.log("custom helper");\n';
    const scriptPath = path.join(srcDir, 'scripts', 'helper.mjs');

    writeText(path.join(srcDir, 'BOT.md'), customSop);
    writeText(scriptPath, customScript);
    fs.chmodSync(scriptPath, 0o755);
    writeText(path.join(srcDir, 'MEMORY.md'), '## Lessons\n- PRIVATE SOURCE MEMORY SECRET\n');
    writeText(path.join(srcDir, 'STATUS.md'), 'Last run: private source status\n');
    writeText(path.join(srcDir, 'memory', 'daily', '2026-12-15.md'), 'private daily log\n');
    writeText(path.join(srcDir, 'memory', 'topics', 'internal.md'), 'private topic\n');
    writeText(path.join(srcDir, 'data', 'items.sqlite'), 'binary-sqlite-placeholder');
    writeText(path.join(srcDir, '.env'), 'SECRET_KEY=do-not-clone-me\n');
    writeText(path.join(srcDir, '.env.local'), 'LOCAL_SECRET=nope\n');

    const cloneRes = runCli(['init', '--bot', 'alpha-clone', '--clone', 'alpha-bot'], { cwd: target });
    assert.equal(cloneRes.status, 0, `clone failed:\n${cloneRes.stdout}\n${cloneRes.stderr}`);

    const dstDir = path.join(target, 'bots', 'alpha-clone');

    assert.equal(readText(path.join(dstDir, 'BOT.md')), customSop);
    assert.equal(readText(path.join(dstDir, 'scripts', 'helper.mjs')), customScript);
    assert.ok((fs.statSync(path.join(dstDir, 'scripts', 'helper.mjs')).mode & 0o111) !== 0);
    assert.ok(exists(path.join(dstDir, 'AGENTS.md')));

    const dstMeta = readBotJsonFile(path.join(dstDir, 'bot.json'));
    assert.equal(dstMeta.id, 'alpha-clone');
    assert.equal(dstMeta.clonedFrom, 'alpha-bot');

    const dstMemory = readText(path.join(dstDir, 'MEMORY.md'));
    assert.ok(!dstMemory.includes('PRIVATE SOURCE MEMORY SECRET'), 'Source MEMORY.md must not be cloned');

    const dstStatus = readText(path.join(dstDir, 'STATUS.md'));
    assert.ok(!dstStatus.includes('private source status'), 'Source STATUS.md must not be cloned');
    assert.equal(exists(path.join(dstDir, 'BOOTSTRAP.md')), false);

    assert.ok(!exists(path.join(dstDir, 'memory', 'daily', '2026-12-15.md')));
    assert.ok(!exists(path.join(dstDir, 'memory', 'topics', 'internal.md')));
    assert.ok(!exists(path.join(dstDir, 'data', 'items.sqlite')));
    assert.ok(!exists(path.join(dstDir, '.env')));
    assert.ok(!exists(path.join(dstDir, '.env.local')));

    const manifest = readManifestFile(path.join(target, '.silibot.json'));
    assert.ok(manifest.bots['alpha-clone']);
    assert.ok(manifest.managed['bots/alpha-clone/AGENTS.md']);
  } finally {
    removeDir(root);
  }
});
