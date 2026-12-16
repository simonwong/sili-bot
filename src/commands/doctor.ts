import { CLI_BIN, getErrorCode, getErrorMessage, getKitVersion } from '../constants.js';
import { runDiagnostics } from '../doctor-engine.js';
import { createGitAdapter } from '../git.js';
import type {
  CliContext,
  DoctorCheck,
  DoctorReport,
  WritableStreamLike,
} from '../types.js';
import { Workspace } from '../workspace.js';

function printDoctorUsage(stream: WritableStreamLike): void {
  stream.write(`Usage: ${CLI_BIN} doctor [--fix] [--json]\n`);
}

function buildErrorReport(rootDir: string | null, id: string, message: string): DoctorReport {
  return {
    ok: false,
    rootDir: rootDir || null,
    kitVersion: getKitVersion(),
    summary: { ok: 0, warn: 0, error: 1, fixed: 0 },
    checks: [{ id, severity: 'error', fixed: false, message }],
  };
}

function formatCheckBadge(check: DoctorCheck): string {
  if (check.fixed) return '[FIXED]';
  switch (check.severity) {
    case 'error':
      return '[ERR]';
    case 'warn':
      return '[WARN]';
    case 'ok':
      return '[OK]';
    default: {
      const _exhaustive: never = check.severity;
      return _exhaustive;
    }
  }
}

function writeReport(
  report: DoctorReport,
  { jsonMode, stdout }: { jsonMode: boolean; stdout: WritableStreamLike },
): number {
  if (jsonMode) {
    stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return report.ok ? 0 : 1;
  }

  stdout.write(`sili-bot doctor${report.rootDir ? ` (${report.rootDir})` : ''}\n`);
  for (const check of report.checks) {
    stdout.write(`  ${formatCheckBadge(check)} ${check.message}\n`);
    if (check.hint) {
      stdout.write(`        Hint: ${check.hint}\n`);
    }
  }

  const { ok, warn, error, fixed } = report.summary;
  stdout.write(
    `\nSummary: ${ok} ok, ${warn} warn, ${error} error` +
      (fixed > 0 ? `, ${fixed} fixed` : '') +
      '\n',
  );

  return report.ok ? 0 : 1;
}

/**
 * CLI adapter for `silibot doctor [--fix] [--json]`.
 */
export async function runDoctor({
  flags = {},
  cwd = process.cwd(),
  stdout = process.stdout,
}: CliContext = {}): Promise<number> {
  if (flags.help || flags.h) {
    printDoctorUsage(stdout);
    return 0;
  }

  const fixMode = Boolean(flags.fix);
  const jsonMode = Boolean(flags.json);

  let workspace: Workspace;
  try {
    workspace = Workspace.open(cwd);
  } catch (err: unknown) {
    return writeReport(buildErrorReport(null, 'instance', getErrorMessage(err)), {
      jsonMode,
      stdout,
    });
  }

  let manifest;
  try {
    manifest = workspace.readManifest();
  } catch (err: unknown) {
    return writeReport(buildErrorReport(workspace.rootDir, 'manifest', getErrorMessage(err)), {
      jsonMode,
      stdout,
    });
  }

  const git = createGitAdapter(workspace.rootDir);

  if (!fixMode) {
    const report = runDiagnostics(workspace, manifest, git, { fix: false });
    return writeReport(report, { jsonMode, stdout });
  }

  try {
    const report = await workspace.withLock(() => {
      const freshManifest = workspace.readManifest();
      return runDiagnostics(workspace, freshManifest, git, { fix: true });
    });
    return writeReport(report, { jsonMode, stdout });
  } catch (err: unknown) {
    const code = getErrorCode(err);
    const id = code === 'CORRUPT_MANIFEST' || code === 'UNSUPPORTED_SCHEMA' ? 'manifest' : 'lock';
    return writeReport(buildErrorReport(workspace.rootDir, id, getErrorMessage(err)), {
      jsonMode,
      stdout,
    });
  }
}
