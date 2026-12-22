export type BotId = string & { readonly __brand: 'BotId' };
export type SafeRelPath = string & { readonly __brand: 'SafeRelPath' };
export type Sha256Hex = string & { readonly __brand: 'Sha256Hex' };

export type SilibotErrorCode =
  | 'PATH_ESCAPE'
  | 'SYMLINK_FORBIDDEN'
  | 'ENOTDIR'
  | 'EISDIR'
  | 'EINVAL'
  | 'LOCKED'
  | 'INVALID_SILIBOT_ROOT'
  | 'NOT_IN_INSTANCE'
  | 'INVALID_TARGET_DIR'
  | 'CORRUPT_MANIFEST'
  | 'UNSUPPORTED_SCHEMA'
  | 'CORRUPT_GITIGNORE'
  | 'MISSING_TEMPLATE'
  | 'INVALID_BOT_ID'
  | 'INVALID_BOT_SOURCE'
  | 'BOT_EXISTS'
  | 'CASE_COLLISION'
  | 'UNTRACKED_DIR_EXISTS'
  | 'CLONE_SOURCE_MISSING'
  | 'INVALID_JOURNAL'
  | 'INVALID_BACKUP_DIR'
  | 'CONCURRENT_MODIFICATION'
  | 'NEWER_INSTANCE'
  | 'PENDING_UPDATE'
  | 'NESTED_WORKSPACE'
  | 'BOT_NOT_FOUND';

export interface TemplateFileSpec {
  readonly relPath: string;
  readonly template: string;
}

export interface ManagedFileEntry {
  template?: unknown;
  baseSha256?: unknown;
  [key: string]: unknown;
}

export interface BotRegistryEntry {
  createdAt?: unknown;
  clonedFrom?: unknown;
  [key: string]: unknown;
}

export interface Manifest {
  schemaVersion: number;
  kitVersion: string;
  managed: Record<string, ManagedFileEntry>;
  bots: Record<string, BotRegistryEntry>;
}

export interface BotJson {
  id: string;
  description?: string;
  clonedFrom?: string;
  requiredEnv?: string[];
}

export type GitignoreBlockState =
  | { kind: 'missing' }
  | { kind: 'valid'; startIdx: number; endIdx: number }
  | { kind: 'corrupt'; error: string };

export type GitignoreApplyResult =
  | { kind: 'corrupt'; error: string }
  | { kind: 'ok'; content: string; changed: boolean };

export type GitignorePlan =
  | { kind: 'symlink'; error: string }
  | { kind: 'corrupt'; error: string }
  | { kind: 'unchanged'; existedBefore: boolean }
  | {
      kind: 'update';
      existedBefore: boolean;
      existingContent: string;
      nextContent: string;
    };

export interface GitRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error: Error | null;
}

export type GitRunner = (args: string[], cwd: string) => Partial<GitRunResult>;

export type GitInitResult =
  | { status: 'existing' }
  | { status: 'initialized' }
  | { status: 'unavailable'; reason: string };

export interface DirtyGitFile {
  code: string;
  relPath: string;
}

export type GitTrackedFilesResult =
  | { ok: true; files: string[] }
  | { ok: false; error: string };

export interface GitAdapter {
  hasGitDir(): boolean;
  init(): GitInitResult;
  hasHead(): boolean;
  getDirtyFiles(relPaths: readonly string[]): DirtyGitFile[];
  listTrackedFiles(): GitTrackedFilesResult;
}

export type BotIdValidationResult =
  | { ok: true }
  | { ok: false; error: string };

export type BotSource =
  | { kind: 'blank' }
  | { kind: 'clone'; sourceBotId: string };

export interface AddBotOptions {
  botId: string;
  source?: BotSource;
  description?: string;
}

export interface AddBotResult {
  botId: BotId;
  botDir: string;
  mode: BotSource['kind'];
  managedAgentsRel: string;
  createdFiles: string[];
  /** Source paths a clone deliberately left behind, relative to the source bot directory. */
  notCopied: string[];
  gitignoreRefreshed: boolean;
}

export interface ArchiveBotResult {
  /** Archive location, or `null` when the bot directory was already gone and only its registration was removed. */
  archiveDirRel: string | null;
  gitignoreRefreshed: boolean;
}

export type ManagedUpdateAction =
  | {
      relPath: string;
      kind: 'restore-missing' | 'add-managed';
      template: string;
      oldSha: null;
      baseSha: string | null;
      newSha: Sha256Hex;
      oldContent: null;
      newContent: string;
      isManagedEntry: true;
      existedBefore: false;
    }
  | {
      relPath: string;
      kind: 'safe-update' | 'accepted-overwrite';
      template: string;
      oldSha: Sha256Hex;
      baseSha: string | null;
      newSha: Sha256Hex;
      oldContent: string;
      newContent: string;
      isManagedEntry: true;
      existedBefore: true;
    }
  | {
      relPath: string;
      kind: 'retire-managed';
      template: string;
      oldSha: Sha256Hex;
      baseSha: string;
      newSha: null;
      oldContent: string;
      newContent: null;
      isManagedEntry: true;
      existedBefore: true;
    };

export type GitignoreUpdateAction =
  | {
      relPath: '.gitignore';
      kind: 'gitignore-update';
      template: 'managed/gitignore.block';
      oldSha: Sha256Hex;
      baseSha: null;
      newSha: Sha256Hex;
      oldContent: string;
      newContent: string;
      isManagedEntry: false;
      existedBefore: true;
    }
  | {
      relPath: '.gitignore';
      kind: 'gitignore-update';
      template: 'managed/gitignore.block';
      oldSha: null;
      baseSha: null;
      newSha: Sha256Hex;
      oldContent: string;
      newContent: string;
      isManagedEntry: false;
      existedBefore: false;
    };

export type UpdateAction = ManagedUpdateAction | GitignoreUpdateAction;

export interface UpdateConflict {
  relPath: string;
  template: string;
  oldContent: string;
  newContent: string;
}

export interface MissingManagedFile {
  relPath: string;
  template: string;
}

export interface ManifestShaRefresh {
  relPath: string;
  template: string;
  newSha: Sha256Hex;
}

export interface UpdatePlan {
  cliVersion: string;
  actions: UpdateAction[];
  conflicts: UpdateConflict[];
  missingFiles: MissingManagedFile[];
  upToDate: string[];
  keptLocal: string[];
  manifestShaRefreshes: ManifestShaRefresh[];
  /** Manifest entries to drop without touching any file on disk. */
  unmanaged: string[];
  blockingErrors: string[];
  warnings: string[];
  newEnvKeys: string[];
}

export interface ConflictArtifactItem {
  relPath: string;
  candidateRel: string;
  diffRel: string;
  diffText: string;
}

export interface ConflictArtifacts {
  opId: string;
  items: ConflictArtifactItem[];
}

export interface ApplyUpdateResult {
  backupDirRel: string | null;
  cliVersion: string;
}

export interface RecoveryTarget {
  relPath: SafeRelPath;
  existedBefore: boolean;
  /** Hash of the exact bytes the update wrote (`null` if it removed the file); `undefined` for journals from v0.1.0. */
  newSha?: string | null;
}

export interface UpdateJournal {
  opId: string;
  createdAt: string;
  backupDir: string;
  targets?: unknown;
  files?: unknown;
}

export type RecoveryResult =
  | { kind: 'nothing' }
  | {
      kind: 'dry-run';
      opId: string;
      backupDirRel: string;
      targets: RecoveryTarget[];
      kept: string[];
    }
  | {
      kind: 'recovered';
      opId: string;
      backupDirRel: string;
      restored: string[];
      removed: string[];
      /** Files that may have been edited since the interrupted update; their content is not rolled back. */
      kept: string[];
    };

export type DoctorSeverity = 'ok' | 'warn' | 'error';

export interface DoctorCheck {
  id: string;
  severity: DoctorSeverity;
  fixed: boolean;
  message: string;
  path?: string;
  hint?: string;
}

export interface DoctorSummary {
  ok: number;
  warn: number;
  error: number;
  fixed: number;
}

export interface DoctorReport {
  ok: boolean;
  rootDir: string | null;
  kitVersion: string;
  summary: DoctorSummary;
  checks: DoctorCheck[];
}

export interface WritableStreamLike {
  write(chunk: string): boolean | void;
}

export interface CliFlags {
  check?: boolean;
  'dry-run'?: boolean;
  fix?: boolean;
  json?: boolean;
  'no-git'?: boolean;
  'restore-missing'?: boolean;
  recover?: boolean;
  help?: boolean;
  h?: boolean;
  version?: boolean;
  v?: boolean;
  force?: boolean;
  bot?: string;
  clone?: string;
  description?: string;
  accept?: string | string[];
  keep?: string | string[];
}

export interface ParsedCliArgs {
  command: string | null;
  args: string[];
  flags: CliFlags;
  unknownFlags: string[];
}

export interface CliContext {
  args?: string[];
  flags?: CliFlags;
  cwd?: string;
  stdout?: WritableStreamLike;
  stderr?: WritableStreamLike;
}

export type CliCommandHandler = (ctx?: CliContext) => Promise<number>;
