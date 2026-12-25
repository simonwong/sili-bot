---
name: silibot-doctor
description: Diagnose workspace health, guide memory cleanup and requests to forget something, and coordinate safe repairs.
---

# Silibot doctor

Run workspace diagnostics, triage security errors first, and guide user-confirmed repairs and bounded memory cleanup.

## Scope

Run this procedure only as the main bot at the instance root. Never edit `AGENTS.md` or built-in `silibot-*` skill files directly.

## Steps

1. Run `silibot doctor --json` from the instance root and group checks by `error`, `warn`, and `ok`.
2. Handle every `error` check before any cleanup or feature work:
   - For `sensitive-tracked`, report only the tracked file path and never read or print `.env` contents. Tell the user to untrack the path with `git rm --cached <path>` and rotate any exposed credentials.
   - For `pending-update`, use the recovery step of the `silibot-update` workflow.
   - For `nested-git`, confirm with the user before deleting the nested `.git` directory inside `bots/`.
   - For corrupt `.gitignore` markers, show the error and ask the user to fix the `# >>> sili-bot managed >>>` and `# <<< sili-bot managed <<<` markers manually without guessing.
   - For symlink errors, report the flagged path and ask the user to replace the symlink with a regular file or directory.
3. For structural `warn` checks on missing required directories or a missing or outdated `.gitignore` managed block, explain what `--fix` changes and run `silibot doctor --fix` after user confirmation. If managed files are missing, outdated, or modified, use the `silibot-update` workflow instead.
   - For `kit-version`, tell the user to install the newer sili-bot release. Do not run `silibot update` with the older one.
   - For `git-commits`, run `git status` with the user, look for files that should stay private, and make the first commit only after confirmation.
   - For `lock`, follow the hint. Delete `.silibot/lock` only when the user confirms that no other `silibot` command is running.
   - For `secret-permissions`, run `chmod 600` on the listed paths after confirmation without opening the files.
   - For a missing registered bot directory or an unregistered one, offer `silibot archive <bot-id>`.
4. Review Tier-2 hygiene warnings with the user and apply only the cleanup steps they approve:
   - For `memory-budget`, or when the user asks to consolidate memory, follow these steps. Do not change any file before step 3. Audit a sub-bot `bots/<name>/MEMORY.md` only if the user asks to debug that sub-bot, and keep its topics and archive under `bots/<name>/memory/`.
     1. Draft the new `MEMORY.md` with `## Lessons` at the top, at or below 150 lines and 4096 bytes:
        - Add missed lessons and decisions with their reasons from recent `memory/daily/` logs. Resolve relative dates against the date of the log, not today.
        - Merge overlapping notes. Every distinct fact, name, date, and reason must survive. Do not merge notes about different subjects, and keep the language of the originals.
        - Replace detailed material with a one-line pointer to `memory/topics/<topic>.md`.
     2. Show the user every entry that would be merged away, moved, or removed as stale or transient, and wait for confirmation.
     3. Write the topic files. Then append each merged-away or removed entry word for word to `memory/archive/YYYY-MM.md` with today's date and the reason.
     4. Write the new `MEMORY.md` last. To restore an entry later, copy it back from the archive.
   - When the user asks to forget something, find it in `MEMORY.md` and everywhere under `memory/`, including `memory/archive/`, show the matches, and delete them after confirmation. Do not archive them. Tell the user that earlier Git commits may still contain the text.
   - When you find a password, token, or key in `MEMORY.md` or `memory/`, report only the file and line, never the value. Do not archive it or copy it to another file. Delete it after confirmation, and tell the user to rotate it because earlier Git commits may still contain it.
   - For `user-budget`, trim stale details out of `USER.md` or move shared project notes into `shared/` or `memory/topics/` so `USER.md` stays under 1500 words.
   - For `bot-budget`, move procedures from the flagged `BOT.md` into a skill and reference data into `memory/topics/`.
   - For `daily-archive`, extract durable facts and lessons from older logs into `memory/topics/` or `MEMORY.md`, then confirm before moving those logs into monthly folders such as `memory/daily/YYYY-MM/`. Old logs are not loaded at startup, so there is no need to delete them.
   - For `daily-size`, condense the flagged log after confirmation. First write bulk output to `data/` and details to `memory/topics/` in the directory of the bot that owns the log, such as `bots/<name>/data/`. Then shorten the log to one line per event with a pointer. Keep every distinct fact.
   - For `backup-bloat`, list `.silibot/backups/` snapshots and ask for confirmation before removing older snapshots while keeping the newest 3 to 5 snapshots.
5. Re-run `silibot doctor` and report the updated `ok`, `warn`, and `error` counts.

## Safety rules

- Never read, print, or copy secret values from any `.env` file or `secrets/` directory.
- Never delete `MEMORY.md` entries, files or entries under `memory/`, or `.silibot/backups/` snapshots without explicit user confirmation.
- Never load `bots/<name>/MEMORY.md` during routine root checks unless the user explicitly asks to audit that sub-bot.
