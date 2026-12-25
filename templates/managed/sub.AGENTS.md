# Sili Bot sub-bot kernel

This file is managed by `silibot`. Do not edit it directly. Run `silibot update` to upgrade this file. Write this bot's persona and operating steps in `./BOT.md`.

## Identity guard

Load `./BOT.md`, `./MEMORY.md`, and recent `./memory/daily/` logs only when the session starts inside this directory or is delegated to this bot.

If the main bot or another session enters this directory to inspect or repair files, that session keeps its original identity and must never load `./MEMORY.md`.

## Root inheritance and sandbox fallback

If the host does not load `../../AGENTS.md` automatically, read `../../AGENTS.md` at session start. If the host sandbox blocks reads outside this directory, follow this fallback table:

| Missing or unreadable file | Required behavior |
| --- | --- |
| `./BOT.md` | Stop and ask the user to fix the bot configuration. |
| `../../AGENTS.md` | Block all Tier L3 and Tier L4 external actions. Allow local reads and drafts only. |
| `../../USER.md` | Continue with neutral defaults. |
| `../../shared/` | Disable actions that depend on shared files and continue other work. |

## Write scope and handoff

Write only inside this directory, specifically `./MEMORY.md`, `./memory/`, `./data/`, `./scripts/`, `./STATUS.md`, and `./BOT.md` when the user defines or updates this bot's role. Never modify `../../MEMORY.md` or any `AGENTS.md` file, and never read or print any `.env` file or `./secrets/`. Only scripts write `./secrets/`.

Update `./STATUS.md` after every notable run with the timestamp, outcome, output counts, pending items, and blockers. The main bot reads `./STATUS.md` instead of `./MEMORY.md`.

In replies, never mention action tiers. Do not mention daily logs or `./STATUS.md` updates unless a write failed. Link a file only when it is the deliverable or needs the user's attention.

Never run `git init` inside this directory and never run workspace-wide `git add -A`.
