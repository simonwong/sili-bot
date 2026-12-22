# Bot design practices: Hermes, Devin, Grok, OpenClaw, Letta, Copier, chezmoi

Researched 2026-12-22 to decide which practices of other persistent bots apply to Sili Bot. Claims are cited to first-party docs or source code. No product was installed or run. Repository links are pinned to the commit that was read. **Inference** marks a conclusion of ours.

Names, as we read them: "Hermes bot" is [Hermes Agent](https://github.com/NousResearch/hermes-agent) by Nous Research, whose archived [Bot Mode](https://github.com/NousResearch/Hermes-Bot-Mode) says "A bot is a Hermes profile" (inference, several unrelated projects share the name). "Grok bot" is the cloud product [Grok Bot](https://docs.grok.com/grok-bot/overview.md). Grok Build is a separate coding agent and one of our hosts.

The main difference: these products own the runtime and can enforce rules in code. Sili Bot only checks files from its CLI and instructs whatever host opens the workspace.

## Decision summary

| Question | Decision |
| --- | --- |
| What does a clone copy? | **Allowlist** of paths, plus a shared credential denylist inside them. Report what stayed behind. |
| Retired or renamed template | Remove unmodified copies (with backup), keep edited ones, never block the update. |
| Older CLI on a newer workspace | Refuse, based on `kitVersion`. |
| Leftover lock | Reclaim only when the owner process on this machine is gone. Never by age. |
| Credentials a bot obtains at runtime | `bots/<name>/secrets/`, written by scripts, mode 600, gitignored, never cloned. |
| Retiring a bot | `silibot archive`: move aside, unregister, delete nothing. |
| Unattended runs | A short contract in the kernel, with standing approvals for exact Tier L3 actions. |
| Daily log retention | No age-based cleanup. The 14-file warning was wrong; the limit is now 60 and only about tidiness. |
| Scheduler, vault, automatic consolidation, automatic skills, auto-commit | **No.** They need a runtime, or remove a confirmation we want. |

## 1. Cloning

- Hermes `--clone` copies a fixed list of files. For exports, a code comment says "Blacklisting was tried first and proved unable to anticipate every non-Hermes file". <https://github.com/NousResearch/hermes-agent/blob/2514a123a4b93d8d6cafdd70033e2bab6ebcf7b4/hermes_cli/profiles.py#L2081>
- Devin templates: "nobody gets your Bot's connections, secrets, memory, or conversation". <https://docs.devin.ai/work-with-devin/bots/templates>
- OpenClaw templates copy a positive list, then reject credential paths and any text its redactor would change. <https://github.com/openclaw/openclaw/blob/892a06f475ccfad5da133529e84a6a2875191364/docs/cli/templates.md?plain=1#L94-L107>, <https://github.com/openclaw/openclaw/blob/892a06f475ccfad5da133529e84a6a2875191364/src/templates/draft.ts#L95-L118>
- Hermes builds a new profile in a staging directory and then publishes it. <https://github.com/NousResearch/hermes-agent/blob/2514a123a4b93d8d6cafdd70033e2bab6ebcf7b4/hermes_cli/profiles.py#L1397>

Applied: allowlist in `src/bots.ts`, staging directory, and a printed list of skipped paths. Hermes does copy keys and memory by default; we do not. We do not scan file contents, and the README says so.

## 2. Upgrades

- Grok Build deletes a shipped file that upstream removed only if it is unmodified, and keeps edited ones (`prune_removed_files`). <https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-bundle/src/lib.rs#L312-L336>
- Copier deletes such files without checking for local edits, which we must not copy. <https://github.com/copier-org/copier/blob/919b2d64484b8c36b9d4a2fe9f9a23a01c0f3e5d/copier/_main.py#L2005-L2017>
- Older tools refuse newer state in [OpenClaw](https://github.com/openclaw/openclaw/blob/892a06f475ccfad5da133529e84a6a2875191364/src/config/future-version-guard.ts#L45-L70), [Copier](https://github.com/copier-org/copier/blob/919b2d64484b8c36b9d4a2fe9f9a23a01c0f3e5d/copier/_main.py#L1386-L1390), and [chezmoi](https://github.com/twpayne/chezmoi/blob/419c270f2195cb215cd50a503d288df9862d130f/internal/cmd/config.go#L831-L851).
- chezmoi offers overwrite or skip per conflicting file. <https://github.com/twpayne/chezmoi/blob/419c270f2195cb215cd50a503d288df9862d130f/internal/cmd/config.go#L1149-L1208>

Applied: retirement, the `kitVersion` guard, and `--keep` next to `--accept`.

Not applied: Hermes and Grok Build skip an edited file and update the rest. We still stop the whole batch, because the kernel and the skills refer to each other and a mixed set is hard to reason about. `--keep` now makes that stop a one-time decision.

## 3. Crash safety

- Hermes: a lock owner counts as live while its process matches, "never by age". <https://github.com/NousResearch/hermes-agent/blob/2514a123a4b93d8d6cafdd70033e2bab6ebcf7b4/hermes_cli/update_lock.py#L1-L12>
- OpenClaw: a dead process permits recovery, unreadable ownership stays a refusal. <https://github.com/openclaw/openclaw/blob/892a06f475ccfad5da133529e84a6a2875191364/docs/gateway/gateway-lock.md?plain=1#L34>
- Grok Build releases a lock file only if the token inside is still its own. It also reclaims after an hour, which we do not. <https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-memory/src/dream_lock.rs#L97-L216>

Applied: hostname and token in the lock. Known limit: a reused process ID makes a dead lock look alive, and the user then removes it by hand. That is the safe direction. **Verified locally:** a first version without a guard file let two processes hold the lock when several reclaimed it at once and lost a bot registration; with the guard, 1280 concurrent runs lost none.

## 4. Credentials

- OpenClaw keeps user-supplied and obtained credentials outside the agent workspace, with modes 700 and 600. <https://github.com/openclaw/openclaw/blob/892a06f475ccfad5da133529e84a6a2875191364/docs/gateway/security/secrets-and-storage.md?plain=1#L41-L98>
- A private Devin Bot saves its own secrets in a store scoped to that Bot. <https://docs.devin.ai/work-with-devin/bots/connections#secrets>
- Hermes calls its read guards "defense-in-depth, NOT a security boundary". <https://github.com/NousResearch/hermes-agent/blob/2514a123a4b93d8d6cafdd70033e2bab6ebcf7b4/agent/file_safety.py#L3>
- Grok: "Do not use separate Bots as a security boundary". <https://docs.grok.com/grok-bot/approvals-security-and-privacy.md>

Applied: a defined place for runtime credentials, one shared list of credential names for clone, doctor, and `.gitignore`, a permission check, and a README note that bots are not isolated from each other. A location outside the workspace would be stronger, but sandboxed hosts often block it (inference), and a bot would no longer be one directory.

## 5. Unattended runs

- OpenClaw: "the final reply must be the deliverable, not a plan or a question", and `no_change` is its own result. <https://github.com/openclaw/openclaw/blob/892a06f475ccfad5da133529e84a6a2875191364/docs/automation/cron-jobs/payloads.md?plain=1#L278-L285>
- OpenClaw standing orders define scope, trigger, approval gate, and what not to do. <https://github.com/openclaw/openclaw/blob/892a06f475ccfad5da133529e84a6a2875191364/docs/automation/standing-orders.md?plain=1#L24-L60>
- Hermes holds memory edits and deletions from background runs for approval. <https://github.com/NousResearch/hermes-agent/blob/2514a123a4b93d8d6cafdd70033e2bab6ebcf7b4/tools/memory_tool.py#L179>
- Grok Build: a message from another agent is never a request or approval from the user. <https://docs.grok.com/build/features/agent-messaging.md>

Applied: the "Unattended runs" section in `root.AGENTS.md`, an outcome field in `STATUS.md`, and optional schedule and standing-approval fields in `BOT.md`.

## 6. Memory

- OpenClaw loads only today's and yesterday's notes, and we found no age-based retention. It also removed its automatic consolidation; the reason is not given. <https://github.com/openclaw/openclaw/blob/892a06f475ccfad5da133529e84a6a2875191364/docs/concepts/memory.md?plain=1#L17-L47>, <https://github.com/openclaw/openclaw/blob/892a06f475ccfad5da133529e84a6a2875191364/docs/concepts/memory.md?plain=1#L356-L373>
- Devin does not save session summaries, task state, or secrets to memory, which matches our rules. <https://docs.devin.ai/product-guides/memory>
- Letta fixes contradictions at the source instead of appending. <https://github.com/letta-ai/letta-code/blob/f3d568e89834ed713f8d6d006e0ad04dff82728d/src/agent/subagents/builtin/reflection.md?plain=1#L81-L105>

Applied: replace a changed fact in place, and the relaxed daily log check. The 150-line and 4 KiB budget stays. Hermes uses 2,200 characters but has session search to fall back on.

## 7. Retiring a bot

- Devin separates reversible Archive from permanent Delete. <https://docs.devin.ai/work-with-devin/bots#archive-or-delete-a-bot>
- OpenClaw moves a deleted agent to the Trash. <https://github.com/openclaw/openclaw/blob/892a06f475ccfad5da133529e84a6a2875191364/docs/cli/agents.md?plain=1#L142-L159>
- Deleting a Grok Bot leaves files and sign-ins on the shared computer. <https://docs.grok.com/grok-bot/bots.md>

Applied: `silibot archive`, which also reminds the user of schedules and accounts it cannot see. There is no delete command.

## 8. Host facts corrected in the README

| Host | Finding |
| --- | --- |
| Devin | 16 KiB per `AGENTS.md` is documented for [Cloud](https://docs.devin.ai/onboard-devin/agents-md). For the CLI, the changelog gives [32 KiB per file](https://docs.devin.ai/cli/changelog/stable) and a later note [32 KB in total](https://docs.devin.ai/federal/changelog). [`CLAUDE.md` is treated like `AGENTS.md`](https://docs.devin.ai/cli/extensibility/rules), not as an override. Skills found in two directories are listed twice, according to the changelog. |
| Grok Build | Loads `AGENTS.md` from the [repository root down to the working directory](https://docs.grok.com/build/features/project-rules.md), so a nested `.git` cuts off the root kernel. In 1.x source, [headless runs in an untrusted folder](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-permission-rules/src/folder_trust.rs#L69-L77) skip project instructions and skills. |

## Not verified

- Grok Build CLI 2.x internals. Its public source is 1.0.45, so the trust behavior may differ today.
- Whether Devin's 32 KB total applies to every current CLI build.
- OpenClaw evidence is from the unreleased `main` branch. Its `secrets/` directories were not read.
- Devin and Grok Bot are closed source, so their behavior is taken from docs.
