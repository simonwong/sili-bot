---
'sili-bot': minor
---

Safer clones, updates, and unattended runs, plus a way to archive bots.

- **New `silibot archive <bot-id>`**: moves a bot to `.silibot/archive/` and unregisters it without deleting anything. Git ignores the archive. Also cleans up a bot whose directory was removed by hand.
- **Clones copy an allowlist**: only `BOT.md`, `.env.example`, `scripts/`, and skills. Files with known credential names, such as `.env.production`, `credentials.json`, or `.npmrc`, are no longer copied, `scripts/data/` no longer goes missing, and the command lists what it left behind. Copied files keep their mode. A failed `init --bot` leaves no partial directory.
- **New `silibot update --keep <relPath>`**: keeps your version of a managed file and settles the conflict until upstream changes again. `--accept` now also resets a locally edited file when upstream did not change, and unknown paths are errors.
- **Older CLIs refuse to touch newer workspaces**, based on `kitVersion`. This includes `update --recover` and `doctor --fix`.
- **`init --bot` and `archive` refresh the managed `.gitignore` block**, so credentials stay ignored in workspaces that have not run `update` yet.
- **`constructor` and `prototype` are no longer valid bot IDs.** They made the workspace unreadable.
- **Removed or renamed templates no longer block `silibot update`.** Unmodified copies are backed up and removed; edited copies stay and become yours.
- **`silibot update --recover` leaves files alone** that may contain edits made after the interruption, and never discards newer registrations in `.silibot.json`.
- **Leftover locks are cleared automatically** when their process on the same machine has ended.
- **`silibot doctor`** reports interrupted updates, leftover locks, repositories without commits, outdated `.gitignore` blocks, credential files open to other accounts, and oversized `BOT.md` files. It detects more credential file names, and the daily log limit is now 60.
- **Stricter arguments**: options that do not belong to a command are rejected, so `silibot init --dry-run` no longer creates a workspace. `silibot init` refuses to nest a workspace inside another one.
- **Kernel**: rules for unattended runs, `bots/<name>/secrets/` for credentials obtained at runtime, and messages from other bots never counting as approval.

After upgrading, `silibot doctor` can report tracked credential files that 0.1.0 did not look for.
