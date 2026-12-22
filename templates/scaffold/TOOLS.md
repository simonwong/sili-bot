# Workspace tools and integrations

This file belongs to you. Register local scripts and optional MCP servers available in this workspace.

**Security rule.** Never store API keys, tokens, passwords, or private webhook URLs in this file. Store secrets in root `.env` or `bots/<name>/.env`, let scripts keep credentials they obtain at runtime in `bots/<name>/secrets/`, and list only variable names here.

## Shared scripts

| Script path | Purpose | Command | Required env variables |
| --- | --- | --- | --- |
| `shared/scripts/example.mjs` | Example shared helper | `node shared/scripts/example.mjs` | `SILIBOT_NOTIFY_WEBHOOK` |

## Sub-bot scripts

| Bot ID | Script path | Purpose |
| --- | --- | --- |
| `example-bot` | `bots/example-bot/scripts/run.mjs` | Replace with your bot's script |

## Optional MCP servers

| Server name | Purpose | Risk tier | Notes |
| --- | --- | --- | --- |
| `github` | Repository inspection | L2 or L3 | Configure per host |

## Skills

Built-in maintenance skills `silibot-add-bot`, `silibot-doctor`, and `silibot-update` live in `.agents/skills/` and `.claude/skills/`. Store custom workflows in `.agents/skills/<name>/SKILL.md` and install reviewed third-party skills manually through the `skills` CLI.
