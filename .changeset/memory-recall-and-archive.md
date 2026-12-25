---
"sili-bot": minor
---

Bots search `memory/` before they say they do not remember something, and they write memory in your language with absolute dates. When the main bot cleans up memory, it moves removed entries to `memory/archive/` so you can restore them. Ask it to forget something, and it deletes the text from `memory/` too, after you confirm. `silibot doctor` has a new `daily-size` warning for recent daily logs above 16384 bytes, because bots read those logs at startup. Run `silibot update` to apply the new rules to an existing workspace.
