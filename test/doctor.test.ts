import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { isPlainObject } from '../dist/manifest.js';
import { parseJsonUnknown } from '../dist/text.js';
import type { DoctorCheck, DoctorReport } from '../dist/types.js';
import {
  type CommandResult,
  createTempDir,
  initInstance,
  readText,
  removeDir,
  runCli,
  runGit,
  writeText,
} from './helpers.js';

function isDoctorCheck(item: unknown): item is DoctorCheck {
  if (!isPlainObject(item)) return false;
  return (
    typeof item.id === 'string' &&
    (item.severity === 'ok' || item.severity === 'warn' || item.severity === 'error') &&
    typeof item.fixed === 'boolean' &&
    typeof item.message === 'string'
  );
}

function parseDoctorReport(res: CommandResult): DoctorReport {
  let parsed: unknown;
  try {
    parsed = parseJsonUnknown(res.stdout);
  } catch (err) {
    assert.fail(
      `doctor --json did not output valid JSON:\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}\nERR: ${err}`,
    );
  }

  if (
    !isPlainObject(parsed) ||
    typeof parsed.ok !== 'boolean' ||
    typeof parsed.kitVersion !== 'string' ||
    !isPlainObject(parsed.summary) ||
    !Array.isArray(parsed.checks) ||
    !parsed.checks.every(isDoctorCheck)
  ) {
    assert.fail(`Unexpected doctor --json shape: ${JSON.stringify(parsed)}`);
  }

  return {
    ok: parsed.ok,
    rootDir: typeof parsed.rootDir === 'string' ? parsed.rootDir : null,
    kitVersion: parsed.kitVersion,
    summary: {
      ok: Number(parsed.summary.ok ?? 0),
      warn: Number(parsed.summary.warn ?? 0),
      error: Number(parsed.summary.error ?? 0),
      fixed: Number(parsed.summary.fixed ?? 0),
    },
    checks: parsed.checks,
  };
}

test('20. clean instance passes doctor and doctor --json outputs valid JSON', () => {
  const root = createTempDir();
  try {
    const target = path.join(root, 'clean-instance');
    initInstance(target);
    assert.equal(runCli(['init', '--bot', 'alpha-bot'], { cwd: target }).status, 0);

    const humanRes = runCli(['doctor'], { cwd: target });
    assert.equal(humanRes.status, 0, `doctor failed on clean instance:\n${humanRes.stdout}\n${humanRes.stderr}`);

    const jsonRes = runCli(['doctor', '--json'], { cwd: target });
    assert.equal(jsonRes.status, 0, `doctor --json failed:\n${jsonRes.stdout}\n${jsonRes.stderr}`);
    const report = parseDoctorReport(jsonRes);
    const errors = report.checks.filter((c) => c.severity === 'error');
    assert.equal(errors.length, 0, `Expected 0 errors on clean instance, got: ${JSON.stringify(errors)}`);
  } finally {
    removeDir(root);
  }
});

test('21. nested .git inside bots/alpha-bot/ triggers error', () => {
  const root = createTempDir();
  try {
    const target = path.join(root, 'nested-git');
    initInstance(target);
    assert.equal(runCli(['init', '--bot', 'alpha-bot'], { cwd: target }).status, 0);

    fs.mkdirSync(path.join(target, 'bots', 'alpha-bot', '.git'), { recursive: true });

    const res = runCli(['doctor', '--json'], { cwd: target });
    assert.notEqual(res.status, 0, 'Nested .git must cause doctor to exit non-zero');
    const report = parseDoctorReport(res);
    const nestedErr = report.checks.find(
      (c) =>
        c.severity === 'error' &&
        JSON.stringify(c).includes('alpha-bot') &&
        JSON.stringify(c).includes('.git'),
    );
    assert.ok(nestedErr, `Expected nested .git error in report:\n${JSON.stringify(report.checks, null, 2)}`);
  } finally {
    removeDir(root);
  }
});

test('22. intermediate ancestor CLAUDE.md triggers warn while top-level home CLAUDE.md is ignored', () => {
  const root = createTempDir();
  try {
    const fakeHome = path.join(root, 'home');
    writeText(path.join(fakeHome, 'CLAUDE.md'), '# Top-level home Claude rules\n');
    writeText(path.join(fakeHome, '.claude', 'CLAUDE.md'), '# Top-level home .claude rules\n');

    const directChild = path.join(fakeHome, 'direct-instance');
    initInstance(directChild);
    const homeIgnoredRes = runCli(['doctor', '--json'], {
      cwd: directChild,
      env: { HOME: fakeHome },
    });
    assert.equal(homeIgnoredRes.status, 0);
    const homeIgnoredReport = parseDoctorReport(homeIgnoredRes);
    assert.ok(
      homeIgnoredReport.checks.some((c) => c.id === 'claude-conflict' && c.severity === 'ok'),
      `Top-level home CLAUDE.md must be ignored:\n${JSON.stringify(homeIgnoredReport.checks, null, 2)}`,
    );

    const intermediateDir = path.join(fakeHome, 'projects');
    writeText(path.join(intermediateDir, 'CLAUDE.md'), '# Intermediate ancestor Claude rules\n');
    const nestedChild = path.join(intermediateDir, 'child-instance');
    initInstance(nestedChild);

    const res = runCli(['doctor', '--json'], { cwd: nestedChild, env: { HOME: fakeHome } });
    assert.equal(res.status, 0, `Warning-only ancestor CLAUDE.md should still exit 0:\n${res.stdout}\n${res.stderr}`);
    const report = parseDoctorReport(res);
    const claudeWarn = report.checks.find(
      (c) =>
        c.id === 'claude-conflict' &&
        c.severity === 'warn' &&
        c.path === path.join(intermediateDir, 'CLAUDE.md'),
    );
    assert.ok(claudeWarn, `Expected intermediate ancestor CLAUDE.md warning in report:\n${JSON.stringify(report.checks, null, 2)}`);
  } finally {
    removeDir(root);
  }
});

test('23. AGENTS.override.md triggers warn', () => {
  const root = createTempDir();
  try {
    const target = path.join(root, 'override-check');
    initInstance(target);

    writeText(path.join(target, 'AGENTS.override.md'), '# Override shadowing AGENTS.md\n');

    const res = runCli(['doctor', '--json'], { cwd: target });
    assert.equal(res.status, 0, `Warning-only AGENTS.override.md should exit 0:\n${res.stdout}\n${res.stderr}`);
    const report = parseDoctorReport(res);
    const overrideWarn = report.checks.find(
      (c) => c.severity === 'warn' && JSON.stringify(c).includes('AGENTS.override.md'),
    );
    assert.ok(overrideWarn, `Expected AGENTS.override.md warning in report:\n${JSON.stringify(report.checks, null, 2)}`);
  } finally {
    removeDir(root);
  }
});

test('24. managed AGENTS.md exceeding byte budget triggers warning (and >24KB triggers error)', () => {
  const root = createTempDir();
  try {
    const target = path.join(root, 'byte-budget');
    initInstance(target);

    writeText(path.join(target, 'AGENTS.md'), `# Oversized AGENTS\n${'a'.repeat(7000)}\n`);
    const warnRes = runCli(['doctor', '--json'], { cwd: target });
    const warnReport = parseDoctorReport(warnRes);
    const budgetIssue = warnReport.checks.find(
      (c) =>
        (c.severity === 'warn' || c.severity === 'error') &&
        JSON.stringify(c).includes('AGENTS.md') &&
        (JSON.stringify(c).includes('6144') || JSON.stringify(c).toLowerCase().includes('byte')),
    );
    assert.ok(budgetIssue, `Expected byte budget warning/error:\n${JSON.stringify(warnReport.checks, null, 2)}`);

    writeText(path.join(target, 'AGENTS.md'), `# Huge AGENTS\n${'b'.repeat(25000)}\n`);
    const errRes = runCli(['doctor', '--json'], { cwd: target });
    assert.notEqual(errRes.status, 0, 'AGENTS.md > 24000 bytes should trigger error');
  } finally {
    removeDir(root);
  }
});

test('25. tracked .env triggers error reporting path ONLY and NEVER leaking the secret value', () => {
  const root = createTempDir();
  try {
    const target = path.join(root, 'secret-leak');
    initInstance(target);
    assert.equal(runCli(['init', '--bot', 'alpha-bot'], { cwd: target }).status, 0);

    const rootSecret = 'sk-live-ROOT-SUPER-SECRET-99887766';
    const botSecret = 'tok-BOT-NEVER-LEAK-44556677';
    writeText(path.join(target, '.env'), `API_KEY=${rootSecret}\n`);
    writeText(path.join(target, 'bots', 'alpha-bot', '.env'), `BOT_TOKEN=${botSecret}\n`);

    const addRes = runGit(['add', '-f', '.env', 'bots/alpha-bot/.env'], { cwd: target });
    assert.equal(addRes.status, 0, `git add -f failed: ${addRes.stderr}`);

    const humanRes = runCli(['doctor'], { cwd: target });
    assert.notEqual(humanRes.status, 0, 'Tracked .env must cause doctor to exit non-zero');
    const humanAll = humanRes.stdout + humanRes.stderr;
    assert.ok(humanAll.includes('.env'), `Expected .env path in doctor output:\n${humanAll}`);
    assert.ok(!humanAll.includes(rootSecret), 'MUST NEVER leak root .env secret value!');
    assert.ok(!humanAll.includes(botSecret), 'MUST NEVER leak bot .env secret value!');

    const jsonRes = runCli(['doctor', '--json'], { cwd: target });
    assert.notEqual(jsonRes.status, 0, 'Tracked .env must cause doctor --json to exit non-zero');
    const jsonAll = jsonRes.stdout + jsonRes.stderr;
    assert.ok(jsonAll.includes('.env'));
    assert.ok(!jsonAll.includes(rootSecret), 'MUST NEVER leak root .env secret value in JSON!');
    assert.ok(!jsonAll.includes(botSecret), 'MUST NEVER leak bot .env secret value in JSON!');
  } finally {
    removeDir(root);
  }
});

test('26. missing .gitignore managed block is repaired by doctor --fix, while corrupt markers fail without guessing', () => {
  const root = createTempDir();
  try {
    const target = path.join(root, 'gitignore-fix');
    initInstance(target);

    const customIgnore = '# My custom rules\nmy-secret-notes/\n';
    writeText(path.join(target, '.gitignore'), customIgnore);

    const fixRes = runCli(['doctor', '--fix'], { cwd: target });
    assert.equal(fixRes.status, 0, `doctor --fix failed:\n${fixRes.stdout}\n${fixRes.stderr}`);
    const repaired = readText(path.join(target, '.gitignore'));
    assert.ok(repaired.includes('my-secret-notes/'), 'Must preserve existing user .gitignore rules');
    assert.ok(repaired.includes('# >>> sili-bot managed >>>'), 'Must append managed start marker');
    assert.ok(repaired.includes('# <<< sili-bot managed <<<'), 'Must append managed end marker');
    assert.ok(repaired.includes('.env'), 'Managed block must ignore .env');

    const corruptIgnore = '# user top\n# >>> sili-bot managed >>>\n.env\n# accidentally deleted end marker\n';
    writeText(path.join(target, '.gitignore'), corruptIgnore);

    const corruptRes = runCli(['doctor', '--fix'], { cwd: target });
    assert.notEqual(corruptRes.status, 0, 'Corrupt .gitignore markers must fail even with --fix');
    assert.equal(
      readText(path.join(target, '.gitignore')),
      corruptIgnore,
      'Must NOT auto-modify or guess corrupt .gitignore markers',
    );
  } finally {
    removeDir(root);
  }
});

test('27. memory-budget warns on >150 lines or >4096 bytes for root and sub-bots while passing at exact 150 lines', () => {
  const root = createTempDir();
  try {
    const target = path.join(root, 'mem-budget');
    initInstance(target);
    assert.equal(runCli(['init', '--bot', 'alpha-bot'], { cwd: target }).status, 0);

    // Exactly 150 lines (under 4096 bytes) must pass without memory-budget warning.
    const exact150 = Array.from({ length: 150 }, (_, idx) => `- line ${idx + 1}`).join('\n') + '\n';
    writeText(path.join(target, 'MEMORY.md'), exact150);

    const okRes = runCli(['doctor', '--json'], { cwd: target });
    assert.equal(okRes.status, 0);
    const okReport = parseDoctorReport(okRes);
    assert.ok(
      okReport.checks.some((c) => c.id === 'memory-budget' && c.severity === 'ok'),
      `Exact 150 lines should pass memory-budget:\n${JSON.stringify(okReport.checks, null, 2)}`,
    );

    // 151 lines on root MEMORY.md and >4096 bytes on sub-bot MEMORY.md should emit warn only.
    const lines151 = Array.from({ length: 151 }, (_, idx) => `- line ${idx + 1}`).join('\n') + '\n';
    const bigBytes = `## Lessons\n- ${'x'.repeat(4200)}\n`;
    writeText(path.join(target, 'MEMORY.md'), lines151);
    writeText(path.join(target, 'bots', 'alpha-bot', 'MEMORY.md'), bigBytes);

    const warnRes = runCli(['doctor', '--json'], { cwd: target });
    assert.equal(warnRes.status, 0, 'memory-budget warnings must exit 0');
    const warnReport = parseDoctorReport(warnRes);
    const warns = warnReport.checks.filter((c) => c.id === 'memory-budget' && c.severity === 'warn');
    assert.equal(warns.length, 2);
    assert.ok(warns.some((c) => c.path === 'MEMORY.md'));
    assert.ok(warns.some((c) => c.path === 'bots/alpha-bot/MEMORY.md'));

    // doctor --fix must NEVER touch MEMORY.md
    assert.equal(runCli(['doctor', '--fix'], { cwd: target }).status, 0);
    assert.equal(readText(path.join(target, 'MEMORY.md')), lines151);
    assert.equal(readText(path.join(target, 'bots', 'alpha-bot', 'MEMORY.md')), bigBytes);
  } finally {
    removeDir(root);
  }
});

test('28. user-budget strips HTML comments, counts words across CJK and English, and warns over 1500 words', () => {
  const root = createTempDir();
  try {
    const target = path.join(root, 'user-budget');
    initInstance(target);

    const commentHeavy = `<!-- ${Array.from({ length: 1600 }, () => 'commentword').join(' ')} -->\n# Profile\n- Focus on clean concise briefs.\n`;
    writeText(path.join(target, 'USER.md'), commentHeavy);

    const okRes = runCli(['doctor', '--json'], { cwd: target });
    assert.equal(okRes.status, 0);
    const okReport = parseDoctorReport(okRes);
    assert.ok(okReport.checks.some((c) => c.id === 'user-budget' && c.severity === 'ok'));

    const bloatedUser = `# Profile\n${Array.from({ length: 1501 }, (_, i) => `word${i}`).join(' ')}\n`;
    writeText(path.join(target, 'USER.md'), bloatedUser);

    const warnRes = runCli(['doctor', '--json'], { cwd: target });
    assert.equal(warnRes.status, 0);
    const warnReport = parseDoctorReport(warnRes);
    const userWarn = warnReport.checks.find((c) => c.id === 'user-budget' && c.severity === 'warn');
    assert.ok(userWarn, `Expected user-budget warning:\n${JSON.stringify(warnReport.checks, null, 2)}`);
    assert.equal(userWarn?.path, 'USER.md');

    assert.equal(runCli(['doctor', '--fix'], { cwd: target }).status, 0);
    assert.equal(readText(path.join(target, 'USER.md')), bloatedUser);
  } finally {
    removeDir(root);
  }
});

test('30. daily-archive warns when memory/daily or bots/<id>/memory/daily exceeds 60 markdown logs', () => {
  const root = createTempDir();
  try {
    const target = path.join(root, 'daily-check');
    initInstance(target);
    assert.equal(runCli(['init', '--bot', 'alpha-bot'], { cwd: target }).status, 0);

    for (let i = 0; i < 61; i++) {
      const day = new Date(Date.UTC(2026, 9, 1 + i)).toISOString().slice(0, 10);
      writeText(path.join(target, 'memory', 'daily', `${day}.md`), `# Log ${day}\n`);
      writeText(
        path.join(target, 'bots', 'alpha-bot', 'memory', 'daily', `${day}.md`),
        `# Bot log ${day}\n`,
      );
    }

    const res = runCli(['doctor', '--json'], { cwd: target });
    assert.equal(res.status, 0);
    const report = parseDoctorReport(res);
    const warns = report.checks.filter((c) => c.id === 'daily-archive' && c.severity === 'warn');
    assert.equal(warns.length, 2);
    assert.ok(warns.some((c) => c.path === 'memory/daily'));
    assert.ok(warns.some((c) => c.path === 'bots/alpha-bot/memory/daily'));

    assert.equal(runCli(['doctor', '--fix'], { cwd: target }).status, 0);
    assert.equal(fs.readdirSync(path.join(target, 'memory', 'daily')).length, 61);
  } finally {
    removeDir(root);
  }
});

test('30b. daily-size warns only for logs of the newest two days above 16384 bytes', () => {
  const root = createTempDir();
  try {
    const target = path.join(root, 'daily-size');
    initInstance(target);
    assert.equal(runCli(['init', '--bot', 'alpha-bot'], { cwd: target }).status, 0);

    const rootDaily = path.join(target, 'memory', 'daily');
    const botDaily = path.join(target, 'bots', 'alpha-bot', 'memory', 'daily');
    const sizeChecks = () => {
      const res = runCli(['doctor', '--json'], { cwd: target });
      assert.equal(res.status, 0);
      return parseDoctorReport(res).checks.filter((c) => c.id === 'daily-size');
    };

    // An older log, a file that is not a daily log, and a log at the exact limit must all pass.
    writeText(path.join(rootDaily, '2026-12-01.md'), 'x'.repeat(20000));
    writeText(path.join(rootDaily, 'notes.md'), 'x'.repeat(20000));
    writeText(path.join(rootDaily, '2026-12-14.md'), 'short\n');
    writeText(path.join(rootDaily, '2026-12-15.md'), 'x'.repeat(16384));
    assert.deepEqual(sizeChecks().map((c) => c.severity), ['ok']);

    // The limit counts UTF-8 bytes, so 6000 Chinese characters exceed it.
    const bigLog = '记'.repeat(6000);
    writeText(path.join(rootDaily, '2026-12-14.md'), bigLog);
    writeText(path.join(botDaily, '2026-12-15.md'), bigLog);
    const warns = sizeChecks();
    assert.ok(warns.every((c) => c.severity === 'warn'));
    assert.deepEqual(warns.map((c) => c.path).sort(), [
      'bots/alpha-bot/memory/daily/2026-12-15.md',
      'memory/daily/2026-12-14.md',
    ]);

    assert.ok(
      warns.some((c) => c.hint?.includes('bots/alpha-bot/data/')),
      'The hint for a sub-bot log must point into that bot directory',
    );

    // Several logs on one day must not hide each other or the previous day.
    writeText(path.join(rootDaily, '2026-12-15-part2.md'), bigLog);
    writeText(path.join(rootDaily, '2026-12-15.old.md'), 'short\n');
    assert.deepEqual(sizeChecks().map((c) => c.path).sort(), [
      'bots/alpha-bot/memory/daily/2026-12-15.md',
      'memory/daily/2026-12-14.md',
      'memory/daily/2026-12-15-part2.md',
    ]);

    assert.equal(runCli(['doctor', '--fix'], { cwd: target }).status, 0);
    assert.equal(readText(path.join(rootDaily, '2026-12-14.md')), bigLog);
  } finally {
    removeDir(root);
  }
});

test('31. backup-bloat warns when .silibot/backups/ exceeds 5 snapshot directories', () => {
  const root = createTempDir();
  try {
    const target = path.join(root, 'backup-check');
    initInstance(target);

    for (let i = 1; i <= 6; i++) {
      fs.mkdirSync(path.join(target, '.silibot', 'backups', `20261215T00000${i}Z-abc12${i}`), {
        recursive: true,
      });
    }

    const res = runCli(['doctor', '--json'], { cwd: target });
    assert.equal(res.status, 0);
    const report = parseDoctorReport(res);
    const backupWarn = report.checks.find((c) => c.id === 'backup-bloat' && c.severity === 'warn');
    assert.ok(backupWarn, `Expected backup-bloat warn:\n${JSON.stringify(report.checks, null, 2)}`);
    assert.equal(backupWarn?.path, '.silibot/backups');

    assert.equal(runCli(['doctor', '--fix'], { cwd: target }).status, 0);
    assert.equal(fs.readdirSync(path.join(target, '.silibot', 'backups')).length, 6);
  } finally {
    removeDir(root);
  }
});
