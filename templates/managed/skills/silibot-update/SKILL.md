---
name: silibot-update
description: Preview and apply managed sili-bot kernel and built-in skill upgrades safely.
---

# Silibot update

Preview upstream template upgrades, resolve managed file conflicts, and verify the workspace after upgrading.

## Scope

Run this procedure only as the main bot at the instance root. Never edit managed `AGENTS.md` files or built-in `silibot-*` skill files directly.

## Steps

1. Run read-only `silibot update --check` from the instance root.
2. Summarize the upgrade plan for the user before writing any file:
   - List the CLI version and the instance version from `.silibot.json`.
   - List files scheduled for update, addition, removal (`retire-managed`), or missing-file restoration.
   - Report any conflicts, any newly added keys in `.env.silibot.example`, and any incomplete journal at `.silibot/tmp/in-progress.json`.
3. If an incomplete update journal exists at `.silibot/tmp/in-progress.json`, preview rollback targets with `silibot update --recover --dry-run`. Run `silibot update --recover` only after user confirmation, then return to Step 1. Recovery leaves files alone that changed after the interruption; report them.
4. Confirm with the user before running `silibot update`. Add `--restore-missing` only if the user explicitly wants deleted managed files recreated.
5. If `silibot update` halts on conflicts, read the generated `.diff` files under `.silibot/tmp/` and explain the changes for each conflicted path. Wait for an explicit choice per file, then run `silibot update --accept <relPath>` to take the upstream version or `silibot update --keep <relPath>` to keep the local one. Never try `--force`.
6. Run `silibot doctor` after the upgrade finishes. Report the backup directory under `.silibot/backups/` and remind the user to copy any newly added `.env.silibot.example` keys into `.env` manually.

## Safety rules

- Never edit Tier-2 user files automatically during an update. `silibot update` never modifies `BOT.md`, `USER.md`, `MEMORY.md`, `STATUS.md`, `shared/`, `scripts/`, or `.env`.
- Never read or print values from `.env` or `bots/*/.env` when checking new `.env.silibot.example` keys. Report variable names only.
