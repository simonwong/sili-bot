# Changelog

All notable changes to `sili-bot` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-15

### Added

- **Runtime-Agnostic Workspace Specification**:
  - Single-`.git`-root multi-bot directory layout compatible with Codex, Claude Code (≥ v2.1.277), Antigravity (`agy`), T3 Code, Cursor, Grok Build, and Devin CLI / Devin Desktop.
  - Three-tier file ownership model: Tier 1 Managed Kernel (`AGENTS.md`, `bots/*/AGENTS.md`, `.gitattributes`, `.env.silibot.example`), Tier 2 Scaffold-Once User Assets (`BOT.md`, `USER.md`, `TOOLS.md`, `MEMORY.md`, `STATUS.md`, `shared/`, `scripts/`, `.env`), and Tier 3 Managed `.gitignore` Block.
- **Managed Kernel & Built-In Maintenance Skills (`templates/`)**:
  - Byte-budgeted English `root.AGENTS.md` (≤ 6144 UTF-8 bytes) and generic `sub.AGENTS.md` (≤ 2048 UTF-8 bytes) with startup identity pinning, bounded memory rules and anti-bloat exclusions (`MEMORY.md` ≤ 150 lines / 4 KiB + `## Lessons` priority), proactive skill-packaging proposals, prompt-cache hygiene, L0–L4 external action guardrails, secret redlines, and standalone sandbox degradation table.
  - English built-in Tier-1 Managed maintenance skills (`silibot-add-bot`, `silibot-doctor` with 4-step memory consolidation, `silibot-update`) synced as regular files into both `.agents/skills/` and `.claude/skills/`.
  - English scaffold templates (`BOT.md` with default `## Soul`, Orca-style inline first-run guidance, and top `Needs you` review routine; plus `USER.md`, `TOOLS.md`, `MEMORY.md`, and `shared/SITES.md`).
- **Zero-Runtime-Dependency Lifecycle CLI (`silibot` / `sili`, Node.js ≥ 20 ESM, built from strict TypeScript `src/`)**:
  - Narrowed top-level CLI surface to three commands (`init`, `update`, `doctor`), delegating scheduling and notifications to host runtimes.
  - `silibot init [targetDir] [--no-git]` and `silibot init --bot <bot-id> [--clone <source>] [--description "..."]`: idempotent workspace initialization (defaults to `./sili-bot`), strict bot ID validation, case-insensitive collision and untracked directory protection, and state-free bot cloning.
  - `silibot update [--check | --dry-run] [--accept <path>] [--restore-missing] [--recover]`: 3-way hash-verified managed updates with newly introduced Tier-1 additions (`add-managed`), CRLF normalization, symlink escape protection, concurrent lock, targeted git dirty check, backup & crash-recovery journal, and explicit rejection of global `--force`.
  - `silibot doctor [--fix] [--json]`: checks manifest validity, nested `.git` errors, intermediate ancestor `CLAUDE.md` and `AGENTS.override.md` conflicts (ignoring top-level home/root Claude configs), `AGENTS.md` UTF-8 byte budgets, managed drift, `.gitignore` managed block integrity, tracked sensitive files without leaking secret values, plus four read-only Tier-2 hygiene warnings (`memory-budget`, `user-budget`, `daily-archive`, `backup-bloat`).
- **Declarative Skills Manifest (`skills.json`)**:
  - Curated third-party skill recommendations with manual `skills` CLI guidance (no automatic third-party skill installation).
- **Automated Verification Suite (`test/*.ts`)**:
  - Strict TypeScript `node:test` coverage across `init`, `update`, `doctor`, template byte budgets and unslop rules, and internal architectural seams.
