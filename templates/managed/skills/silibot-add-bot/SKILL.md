---
name: silibot-add-bot
description: Create and register a new sili-bot sub-bot safely from the instance root.
---

# Silibot add bot

Create a sub-bot under `bots/<bot-id>/` with a managed kernel, clean private state, and registration in `.silibot.json`.

## Scope

Run this procedure only as the main bot at the instance root. Stop if the current session started inside a sub-bot directory under `bots/`.

## Steps

1. Inspect `.silibot.json` and `bots/` to list existing sub-bot IDs.
2. Confirm the required inputs with the user before creating files:
   - Choose a `bot-id` that starts with a lowercase letter and uses 1 to 48 lowercase letters, digits, or hyphens. Avoid reserved names such as `blank`, `shared`, `main`, `root`, `all`, `con`, `prn`, `aux`, and `nul`.
   - Write a one-sentence description of the sub-bot responsibility.
   - Decide whether to pass `--clone <source-bot-id>` to copy `BOT.md` and `scripts/` from an existing sub-bot without copying private memory, data, or `.env` files.
3. Run `silibot init --bot <bot-id> --description "<description>"`, and pass `--clone <source-bot-id>` when cloning. Never create `bots/<bot-id>/AGENTS.md` by hand or edit `.silibot.json` directly.
4. Tell the user that `bots/<bot-id>/` is ready, and offer either to fill in `bots/<bot-id>/BOT.md` now or let the user open or delegate to `<bot-id>` and give it a first task directly.
5. Run `silibot doctor` to verify that the new sub-bot passes all workspace checks.

## Safety rules

- Never run `git init` inside `bots/<bot-id>/` because the workspace keeps one `.git` repository at the instance root.
- Never read, print, or store credentials in `.env` or `bots/<bot-id>/.env`. Ask the user to add real secret values into `bots/<bot-id>/.env` manually.
- Never edit `bots/<bot-id>/AGENTS.md` or this skill file directly. Run `silibot update` to upgrade managed files.
