---
"sili-bot": minor
---

Bots search `memory/` before they say they do not remember something, and they write memory in your language with absolute dates. When the main bot cleans up memory, it moves removed entries to `memory/archive/` so you can restore them. When you ask it to forget something, it deletes the text from `MEMORY.md` and `memory/` after you confirm. `silibot doctor` has a new `daily-size` warning for logs above 16384 bytes from the two latest dates. Bots read those logs at startup. Run `silibot update` to apply the new rules to an existing workspace.
