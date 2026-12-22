import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { BUILTIN_SKILL_SPECS } from '../dist/constants.js';
import {
  TEMPLATES_DIR,
  createTempDir,
  exists,
  gitCommitAll,
  initInstance,
  listFilesRecursive,
  normalizeText,
  readManifestFile,
  readText,
  removeDir,
  runCli,
  sha256Text,
  writeJson,
  writeText,
} from './helpers.js';

test('7. update --check and --dry-run make ZERO filesystem changes (no backups or tmp written)', () => {
  const root = createTempDir();
  try {
    const target = path.join(root, 'workspace');
    initInstance(target);

    const oldAgents = '# Old Managed Kernel v0.0.1\n';
    writeText(path.join(target, 'AGENTS.md'), oldAgents);
    const manifest = readManifestFile(path.join(target, '.silibot.json'));
    manifest.kitVersion = '0.0.1';
    manifest.managed['AGENTS.md'] = {
      template: 'managed/root.AGENTS.md',
      baseSha256: sha256Text(oldAgents),
    };
    writeJson(path.join(target, '.silibot.json'), manifest);
    gitCommitAll(target, 'simulate old baseline');

    const checkRes = runCli(['update', '--check'], { cwd: target });
    assert.equal(checkRes.status, 0, `update --check failed:\n${checkRes.stdout}\n${checkRes.stderr}`);
    assert.equal(readText(path.join(target, 'AGENTS.md')), oldAgents);
    assert.ok(!exists(path.join(target, '.silibot', 'backups')), '.silibot/backups must not be created by --check');
    assert.ok(!exists(path.join(target, '.silibot', 'tmp')), '.silibot/tmp must not be created by --check');

    const userEdit = '# User edited kernel\n';
    writeText(path.join(target, 'AGENTS.md'), userEdit);
    gitCommitAll(target, 'user edit');

    const dryRunRes = runCli(['update', '--dry-run'], { cwd: target });
    assert.equal(readText(path.join(target, 'AGENTS.md')), userEdit);
    assert.ok(!exists(path.join(target, '.silibot', 'backups')), '.silibot/backups must not be created by --dry-run');
    assert.ok(!exists(path.join(target, '.silibot', 'tmp')), '.silibot/tmp must not be created by --dry-run');
    assert.ok(
      (dryRunRes.stdout + dryRunRes.stderr).toLowerCase().includes('conflict'),
      `Expected conflict mentioned in dry-run output:\n${dryRunRes.stdout}\n${dryRunRes.stderr}`,
    );
  } finally {
    removeDir(root);
  }
});

test('8. clean upgrade when L === B && N !== B succeeds, backs up to .silibot/backups/, updates file and manifest', () => {
  const root = createTempDir();
  try {
    const target = path.join(root, 'workspace');
    initInstance(target);

    const oldAgents = '# Old Baseline Kernel v0.0.1\n';
    writeText(path.join(target, 'AGENTS.md'), oldAgents);
    const manifest = readManifestFile(path.join(target, '.silibot.json'));
    manifest.kitVersion = '0.0.1';
    manifest.managed['AGENTS.md'] = {
      template: 'managed/root.AGENTS.md',
      baseSha256: sha256Text(oldAgents),
    };
    writeJson(path.join(target, '.silibot.json'), manifest);
    gitCommitAll(target, 'old baseline');

    const res = runCli(['update'], { cwd: target });
    assert.equal(res.status, 0, `clean update failed:\n${res.stdout}\n${res.stderr}`);

    const expectedTemplate = normalizeText(readText(path.join(TEMPLATES_DIR, 'managed/root.AGENTS.md')));
    assert.equal(normalizeText(readText(path.join(target, 'AGENTS.md'))), expectedTemplate);

    const backupFiles = listFilesRecursive(path.join(target, '.silibot', 'backups'));
    const backedUpAgents = backupFiles.find((f) => f.endsWith('AGENTS.md'));
    assert.ok(backedUpAgents, `Expected AGENTS.md backup under .silibot/backups/, got: ${backupFiles}`);
    assert.equal(
      normalizeText(readText(path.join(target, '.silibot', 'backups', backedUpAgents))),
      normalizeText(oldAgents),
    );

    const updatedManifest = readManifestFile(path.join(target, '.silibot.json'));
    assert.equal(updatedManifest.managed['AGENTS.md']?.baseSha256, sha256Text(expectedTemplate));
    assert.notEqual(updatedManifest.kitVersion, '0.0.1');
  } finally {
    removeDir(root);
  }
});

test('9. user-edited managed AGENTS.md halts entire batch, writes diff to .silibot/tmp/, and --accept upgrades cleanly', () => {
  const root = createTempDir();
  try {
    const target = path.join(root, 'workspace');
    initInstance(target);

    const oldAgents = '# Old Baseline AGENTS v0.0.1\n';
    const userAgents = '# User Modified AGENTS\nCustom user rule\n';
    const oldGitattributes = '* text=auto\n';

    writeText(path.join(target, 'AGENTS.md'), userAgents);
    writeText(path.join(target, '.gitattributes'), oldGitattributes);
    const manifest = readManifestFile(path.join(target, '.silibot.json'));
    manifest.managed['AGENTS.md'] = {
      template: 'managed/root.AGENTS.md',
      baseSha256: sha256Text(oldAgents),
    };
    manifest.managed['.gitattributes'] = {
      template: 'managed/gitattributes',
      baseSha256: sha256Text(oldGitattributes),
    };
    writeJson(path.join(target, '.silibot.json'), manifest);
    gitCommitAll(target, 'user modified AGENTS.md + old gitattributes');

    const conflictRes = runCli(['update'], { cwd: target });
    assert.notEqual(conflictRes.status, 0, 'Conflict update must exit non-zero');
    assert.equal(readText(path.join(target, 'AGENTS.md')), userAgents, 'AGENTS.md must remain untouched');
    assert.equal(
      readText(path.join(target, '.gitattributes')),
      oldGitattributes,
      'Entire batch must halt without modifying safe-update files',
    );
    assert.ok(!exists(path.join(target, 'AGENTS.md.new')), 'Must NOT write AGENTS.md.new in workspace root');

    const tmpFiles = listFilesRecursive(path.join(target, '.silibot', 'tmp'));
    assert.ok(tmpFiles.length > 0, 'Conflict candidate/diff must be written under .silibot/tmp/');
    const combinedOutput = conflictRes.stdout + conflictRes.stderr;
    assert.ok(
      combinedOutput.includes('--accept'),
      `Expected --accept guidance in output:\n${combinedOutput}`,
    );

    const acceptRes = runCli(['update', '--accept', 'AGENTS.md'], { cwd: target });
    assert.equal(acceptRes.status, 0, `update --accept failed:\n${acceptRes.stdout}\n${acceptRes.stderr}`);

    const expectedRoot = normalizeText(readText(path.join(TEMPLATES_DIR, 'managed/root.AGENTS.md')));
    const expectedGitattr = normalizeText(readText(path.join(TEMPLATES_DIR, 'managed/gitattributes')));
    assert.equal(normalizeText(readText(path.join(target, 'AGENTS.md'))), expectedRoot);
    assert.equal(normalizeText(readText(path.join(target, '.gitattributes'))), expectedGitattr);

    const backupFiles = listFilesRecursive(path.join(target, '.silibot', 'backups'));
    const backedUpAgents = backupFiles.find((f) => f.endsWith('AGENTS.md'));
    assert.ok(backedUpAgents, 'Must backup accepted AGENTS.md before overwriting');
    assert.equal(
      normalizeText(readText(path.join(target, '.silibot', 'backups', backedUpAgents))),
      normalizeText(userAgents),
    );
  } finally {
    removeDir(root);
  }
});

test('10. global --force is explicitly rejected', () => {
  const root = createTempDir();
  try {
    const target = path.join(root, 'workspace');
    initInstance(target);

    const res = runCli(['update', '--force'], { cwd: target });
    assert.notEqual(res.status, 0, 'Global --force must be rejected');
    const out = res.stdout + res.stderr;
    assert.ok(out.includes('--force') || out.includes('--accept'), `Expected rejection message, got:\n${out}`);
  } finally {
    removeDir(root);
  }
});

test('11. deleted managed AGENTS.md is NOT silently restored unless --restore-missing is passed', () => {
  const root = createTempDir();
  try {
    const target = path.join(root, 'workspace');
    initInstance(target);
    gitCommitAll(target, 'initial');

    fs.unlinkSync(path.join(target, 'AGENTS.md'));

    runCli(['update'], { cwd: target });
    assert.ok(
      !exists(path.join(target, 'AGENTS.md')),
      'Deleted managed AGENTS.md must NOT be silently restored without --restore-missing',
    );

    const restoreRes = runCli(['update', '--restore-missing'], { cwd: target });
    assert.equal(restoreRes.status, 0, `update --restore-missing failed:\n${restoreRes.stdout}\n${restoreRes.stderr}`);
    assert.ok(exists(path.join(target, 'AGENTS.md')), 'AGENTS.md should be restored with --restore-missing');
    assert.equal(
      normalizeText(readText(path.join(target, 'AGENTS.md'))),
      normalizeText(readText(path.join(TEMPLATES_DIR, 'managed/root.AGENTS.md'))),
    );
  } finally {
    removeDir(root);
  }
});

test('12. corrupt .silibot.json blocks update', () => {
  const root = createTempDir();
  try {
    const target = path.join(root, 'workspace');
    initInstance(target);
    writeText(path.join(target, '.silibot.json'), '{ corrupt json !!!');

    const res = runCli(['update'], { cwd: target });
    assert.notEqual(res.status, 0, 'Corrupt manifest must block update');
  } finally {
    removeDir(root);
  }
});

test('13. manifest schemaVersion: 999 (newer than CLI) refuses downgrade', () => {
  const root = createTempDir();
  try {
    const target = path.join(root, 'workspace');
    initInstance(target);

    const manifest = readManifestFile(path.join(target, '.silibot.json'));
    manifest.schemaVersion = 999;
    writeJson(path.join(target, '.silibot.json'), manifest);

    const res = runCli(['update'], { cwd: target });
    assert.notEqual(res.status, 0, 'Newer schemaVersion must refuse downgrade');
    const out = (res.stdout + res.stderr).toLowerCase();
    assert.ok(
      out.includes('schema') || out.includes('999') || out.includes('version'),
      `Expected schema/version error message, got:\n${out}`,
    );
  } finally {
    removeDir(root);
  }
});

test('14. CRLF line endings in managed AGENTS.md do NOT trigger false conflict or overwrite', () => {
  const root = createTempDir();
  try {
    const target = path.join(root, 'workspace');
    initInstance(target);

    const lfContent = readText(path.join(target, 'AGENTS.md'));
    const crlfContent = lfContent.replace(/\r?\n/g, '\r\n');
    writeText(path.join(target, 'AGENTS.md'), crlfContent);
    gitCommitAll(target, 'crlf up-to-date');

    const resA = runCli(['update'], { cwd: target });
    assert.equal(resA.status, 0, `CRLF up-to-date failed:\n${resA.stdout}\n${resA.stderr}`);
    assert.equal(
      readText(path.join(target, 'AGENTS.md')),
      crlfContent,
      'Up-to-date CRLF file should not be unnecessarily overwritten',
    );

    const oldLf = '# Old Baseline\nLine two\n';
    const oldCrlf = '# Old Baseline\r\nLine two\r\n';
    writeText(path.join(target, 'AGENTS.md'), oldCrlf);
    const manifest = readManifestFile(path.join(target, '.silibot.json'));
    manifest.managed['AGENTS.md'] = {
      template: 'managed/root.AGENTS.md',
      baseSha256: sha256Text(oldLf),
    };
    writeJson(path.join(target, '.silibot.json'), manifest);
    gitCommitAll(target, 'old baseline with crlf');

    const resB = runCli(['update'], { cwd: target });
    assert.equal(resB.status, 0, `CRLF safe-update should not conflict:\n${resB.stdout}\n${resB.stderr}`);
    assert.equal(
      normalizeText(readText(path.join(target, 'AGENTS.md'))),
      normalizeText(readText(path.join(TEMPLATES_DIR, 'managed/root.AGENTS.md'))),
    );
  } finally {
    removeDir(root);
  }
});

test('15. symlink target pointing outside instance root is refused', () => {
  const root = createTempDir();
  try {
    const target = path.join(root, 'workspace');
    const outsideFile = path.join(root, 'outside-secret.txt');
    writeText(outsideFile, 'OUTSIDE CONTENT MUST NOT CHANGE\n');

    initInstance(target);
    fs.unlinkSync(path.join(target, 'AGENTS.md'));
    fs.symlinkSync(outsideFile, path.join(target, 'AGENTS.md'));

    const res = runCli(['update'], { cwd: target });
    assert.notEqual(res.status, 0, 'Symlink managed file must be refused');
    assert.equal(readText(outsideFile), 'OUTSIDE CONTENT MUST NOT CHANGE\n');
  } finally {
    removeDir(root);
  }
});

test('16. concurrent lock (.silibot/lock present) blocks second update', () => {
  const root = createTempDir();
  try {
    const target = path.join(root, 'workspace');
    initInstance(target);

    const lockPath = path.join(target, '.silibot', 'lock');
    writeJson(lockPath, { pid: 99999, createdAt: '2026-12-15T00:00:00Z' });

    const res = runCli(['update'], { cwd: target });
    assert.notEqual(res.status, 0, 'Existing lock must block update');
    const out = (res.stdout + res.stderr).toLowerCase();
    assert.ok(out.includes('lock'), `Expected lock error message, got:\n${out}`);
  } finally {
    removeDir(root);
  }
});

test('17. interrupted update recovery: in-progress.json halts update; --recover restores backup and clears journal', () => {
  const root = createTempDir();
  try {
    const target = path.join(root, 'workspace');
    initInstance(target);

    const opId = '20261215T000000Z-abc123';
    const backupRelDir = `.silibot/backups/${opId}`;
    const originalBackupContent = '# Pre-Crash Original AGENTS.md\n';
    const partialCorruptContent = '# Partial Half-Written Crash State\n';

    writeText(path.join(target, backupRelDir, 'AGENTS.md'), originalBackupContent);
    writeText(path.join(target, 'AGENTS.md'), partialCorruptContent);
    writeJson(path.join(target, '.silibot', 'tmp', 'in-progress.json'), {
      opId,
      backupDir: backupRelDir,
      targets: [{ relPath: 'AGENTS.md', existedBefore: true, newSha: sha256Text(partialCorruptContent) }],
    });

    const blockedRes = runCli(['update'], { cwd: target });
    assert.notEqual(blockedRes.status, 0, 'in-progress.json must halt normal update');
    assert.equal(readText(path.join(target, 'AGENTS.md')), partialCorruptContent);
    assert.ok(
      (blockedRes.stdout + blockedRes.stderr).includes('--recover'),
      `Expected --recover hint:\n${blockedRes.stdout}\n${blockedRes.stderr}`,
    );

    const recoverRes = runCli(['update', '--recover'], { cwd: target });
    assert.equal(recoverRes.status, 0, `update --recover failed:\n${recoverRes.stdout}\n${recoverRes.stderr}`);
    assert.equal(readText(path.join(target, 'AGENTS.md')), originalBackupContent);
    assert.ok(
      !exists(path.join(target, '.silibot', 'tmp', 'in-progress.json')),
      'in-progress.json must be removed after recovery',
    );
  } finally {
    removeDir(root);
  }
});

test('18. targeted git dirty check: dirty memory/daily/ and MEMORY.md do NOT block update', () => {
  const root = createTempDir();
  try {
    const target = path.join(root, 'workspace');
    initInstance(target);

    const oldAgents = '# Old Baseline AGENTS v0.0.1\n';
    writeText(path.join(target, 'AGENTS.md'), oldAgents);
    const manifest = readManifestFile(path.join(target, '.silibot.json'));
    manifest.managed['AGENTS.md'] = {
      template: 'managed/root.AGENTS.md',
      baseSha256: sha256Text(oldAgents),
    };
    writeJson(path.join(target, '.silibot.json'), manifest);
    gitCommitAll(target, 'baseline');

    const dirtyDaily = '# Daily log 2026-12-15\nUncommitted runtime notes.\n';
    const dirtyMemory = '## Lessons\n- Uncommitted memory update.\n';
    writeText(path.join(target, 'memory', 'daily', '2026-12-15.md'), dirtyDaily);
    writeText(path.join(target, 'MEMORY.md'), dirtyMemory);

    const res = runCli(['update'], { cwd: target });
    assert.equal(res.status, 0, `Dirty memory files must NOT block update:\n${res.stdout}\n${res.stderr}`);
    assert.equal(
      normalizeText(readText(path.join(target, 'AGENTS.md'))),
      normalizeText(readText(path.join(TEMPLATES_DIR, 'managed/root.AGENTS.md'))),
    );
    assert.equal(readText(path.join(target, 'memory', 'daily', '2026-12-15.md')), dirtyDaily);
    assert.equal(readText(path.join(target, 'MEMORY.md')), dirtyMemory);
  } finally {
    removeDir(root);
  }
});

test('19. Scaffold-Once files (BOT.md, USER.md, MEMORY.md, scripts/, .env, .env.example) are NEVER touched by update', () => {
  const root = createTempDir();
  try {
    const target = path.join(root, 'workspace');
    initInstance(target);
    const addRes = runCli(['init', '--bot', 'alpha-bot'], { cwd: target });
    assert.equal(addRes.status, 0, `init --bot alpha-bot failed:\n${addRes.stdout}\n${addRes.stderr}`);

    const userFiles: Record<string, string> = {
      'BOT.md': '# Custom Main BOT.md\n',
      'USER.md': '# Custom USER.md\n',
      'MEMORY.md': '# Custom MEMORY.md\n',
      'bots/alpha-bot/scripts/helper.mjs': '#!/usr/bin/env node\n// user customized script\n',
      '.env': 'SILIBOT_NOTIFY_WEBHOOK=https://example.invalid/hook\n',
      '.env.example': 'CUSTOM_USER_EXAMPLE=1\n',
      'bots/alpha-bot/.env': 'BOT_API_TOKEN=secret\n',
      'bots/alpha-bot/.env.example': 'MY_BOT_EXAMPLE=1\n',
    };
    for (const [rel, content] of Object.entries(userFiles)) {
      writeText(path.join(target, rel), content);
    }

    const oldRoot = '# Old Root AGENTS\n';
    const oldSub = '# Old Sub AGENTS\n';
    writeText(path.join(target, 'AGENTS.md'), oldRoot);
    writeText(path.join(target, 'bots/alpha-bot/AGENTS.md'), oldSub);
    const manifest = readManifestFile(path.join(target, '.silibot.json'));
    manifest.managed['AGENTS.md'] = {
      template: 'managed/root.AGENTS.md',
      baseSha256: sha256Text(oldRoot),
    };
    manifest.managed['bots/alpha-bot/AGENTS.md'] = {
      template: 'managed/sub.AGENTS.md',
      baseSha256: sha256Text(oldSub),
    };
    writeJson(path.join(target, '.silibot.json'), manifest);
    gitCommitAll(target, 'pre-update');

    const res = runCli(['update'], { cwd: target });
    assert.equal(res.status, 0, `update failed:\n${res.stdout}\n${res.stderr}`);

    assert.equal(
      normalizeText(readText(path.join(target, 'AGENTS.md'))),
      normalizeText(readText(path.join(TEMPLATES_DIR, 'managed/root.AGENTS.md'))),
    );
    assert.equal(
      normalizeText(readText(path.join(target, 'bots/alpha-bot/AGENTS.md'))),
      normalizeText(readText(path.join(TEMPLATES_DIR, 'managed/sub.AGENTS.md'))),
    );

    const restoreRes = runCli(['update', '--restore-missing'], { cwd: target });
    assert.equal(restoreRes.status, 0, `update --restore-missing failed:\n${restoreRes.stdout}\n${restoreRes.stderr}`);

    for (const [rel, expected] of Object.entries(userFiles)) {
      assert.equal(readText(path.join(target, rel)), expected, `Scaffold file ${rel} must NEVER be touched by update`);
    }
  } finally {
    removeDir(root);
  }
});

test('19b. update adds newly introduced Tier-1 built-in skills safely and requires --accept before adopting unmanaged files', () => {
  const root = createTempDir();
  try {
    const target = path.join(root, 'workspace');
    initInstance(target);

    const manifest = readManifestFile(path.join(target, '.silibot.json'));
    manifest.kitVersion = '0.0.1';
    for (const spec of BUILTIN_SKILL_SPECS) {
      fs.unlinkSync(path.join(target, spec.relPath));
      delete manifest.managed[spec.relPath];
    }
    writeJson(path.join(target, '.silibot.json'), manifest);
    gitCommitAll(target, 'simulate legacy instance without built-in skills');

    const checkRes = runCli(['update', '--check'], { cwd: target });
    assert.equal(checkRes.status, 0, `update --check failed:\n${checkRes.stdout}\n${checkRes.stderr}`);
    assert.ok(checkRes.stdout.includes('[add-managed]'), 'Expected add-managed actions in --check output');
    assert.equal(exists(path.join(target, '.agents/skills/silibot-add-bot/SKILL.md')), false);
    assert.equal(exists(path.join(target, '.silibot', 'backups')), false, '--check must not create .silibot/backups');
    assert.equal(exists(path.join(target, '.silibot', 'tmp')), false, '--check must not create .silibot/tmp');

    const customSkillRel = '.agents/skills/silibot-update/SKILL.md';
    const customSkillText = '# User custom silibot-update skill\nKeep unless accepted.\n';
    writeText(path.join(target, customSkillRel), customSkillText);

    const updateRes = runCli(['update'], { cwd: target });
    assert.equal(updateRes.status, 0, `update failed:\n${updateRes.stdout}\n${updateRes.stderr}`);
    assert.ok(
      updateRes.stdout.includes(`--accept ${customSkillRel}`),
      `Expected --accept warning for unmanaged skill file:\n${updateRes.stdout}`,
    );
    assert.equal(readText(path.join(target, customSkillRel)), customSkillText);

    const manifestMid = readManifestFile(path.join(target, '.silibot.json'));
    assert.equal(manifestMid.managed[customSkillRel], undefined);
    for (const spec of BUILTIN_SKILL_SPECS) {
      if (spec.relPath === customSkillRel) continue;
      assert.equal(
        normalizeText(readText(path.join(target, spec.relPath))),
        normalizeText(readText(path.join(TEMPLATES_DIR, spec.template))),
      );
      assert.ok(manifestMid.managed[spec.relPath]);
    }

    const acceptRes = runCli(['update', '--accept', customSkillRel], { cwd: target });
    assert.equal(acceptRes.status, 0, `update --accept failed:\n${acceptRes.stdout}\n${acceptRes.stderr}`);
    assert.equal(
      normalizeText(readText(path.join(target, customSkillRel))),
      normalizeText(readText(path.join(TEMPLATES_DIR, 'managed/skills/silibot-update/SKILL.md'))),
    );
    const manifestAfter = readManifestFile(path.join(target, '.silibot.json'));
    assert.ok(manifestAfter.managed[customSkillRel]);
  } finally {
    removeDir(root);
  }
});

test('19c. interrupted add-managed update recovery removes newly added file and restores .silibot.json', () => {
  const root = createTempDir();
  try {
    const target = path.join(root, 'workspace');
    initInstance(target);

    const addedRel = '.agents/skills/silibot-doctor/SKILL.md';
    const opId = '20261215T010203Z-def456';
    const backupRelDir = `.silibot/backups/${opId}`;

    const preCrashManifest = readManifestFile(path.join(target, '.silibot.json'));
    preCrashManifest.kitVersion = '0.0.1';
    delete preCrashManifest.managed[addedRel];
    writeJson(path.join(target, backupRelDir, '.silibot.json'), preCrashManifest);

    const addedContent = '# Partial newly added skill\n';
    writeText(path.join(target, addedRel), addedContent);
    writeJson(path.join(target, '.silibot', 'tmp', 'in-progress.json'), {
      opId,
      backupDir: backupRelDir,
      targets: [
        { relPath: addedRel, existedBefore: false, newSha: sha256Text(addedContent) },
        {
          relPath: '.silibot.json',
          existedBefore: true,
          newSha: sha256Text(readText(path.join(target, '.silibot.json'))),
        },
      ],
    });

    const recoverRes = runCli(['update', '--recover'], { cwd: target });
    assert.equal(recoverRes.status, 0, `update --recover failed:\n${recoverRes.stdout}\n${recoverRes.stderr}`);
    assert.equal(exists(path.join(target, addedRel)), false, 'Newly added file must be removed on recovery');
    assert.equal(exists(path.join(target, '.silibot', 'tmp', 'in-progress.json')), false);

    const restoredManifest = readManifestFile(path.join(target, '.silibot.json'));
    assert.equal(restoredManifest.kitVersion, '0.0.1');
    assert.equal(restoredManifest.managed[addedRel], undefined);
  } finally {
    removeDir(root);
  }
});
