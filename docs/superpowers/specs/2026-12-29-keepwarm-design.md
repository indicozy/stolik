# Keep a chat's prompt cache warm (2026-12-29)

**Why.** After an hour idle, the next message re-reads the whole chat uncached. The owner wants chats to stay warm over
breaks. Decided by the owner: always on for 4 hours, plus a command for one chat, up to 24 hours.

**What exists.** The `cache-tax` mod pings every 50 idle minutes with a fork of the session. Tested on 2026-12-29: a ping
read 55k tokens from the cache and did not touch the transcript. The mod keeps a window per session in
`~/.claude/plugins/store/cache-tax_*.json` as `"deadline:<session id>": <epoch ms>`, and deletes it when a ping fails. A
deadline in the future does not prove the cache is warm: the mod opens a new window when a session is resumed, and a killed
process leaves its window behind, so the window can be open on a cold cache.

**Approaches.** (1) Drive the mod from stolik: little code, tested pinger. Picked. (2) A pinger of our own: more code, same
result. (3) Only switch the mod on: stolik's idle close would still end the session, and its pings, after 60 minutes.

## Design

1. **Reader** `src/adapters/keepwarm.ts`: `keepwarmUntil(home, sessionId)` returns the deadline or null. No file, bad JSON or a
   bad value is null. Never throws.
2. **Idle close.** An open window is a busy reason ("keepwarm") in `idleVerdict`: no warning, no close. The check sits
   after the cheap ones, and is not kept in the per-mtime verdict cache, because pings do not change the transcript.
3. **Cost guard.** `decide()` passes with "kept warm" only when the window is open AND the session's live claude process
   started before the transcript's last turn (`startedAt <= analysis.lastAt`). That process has kept the cache warm through
   the last turn. The start comes from `sessionStartedAt(home, sessionId)` in `src/adapters/transcripts.ts` (the latest
   start among the live claude processes of the session, from `~/.claude/sessions/<pid>.json`), read only while a window is
   open. An unknown start gets no bypass: the normal rule applies, and the message is held if it would otherwise be held.
   The check sits after the transcript analysis, because it needs the last turn. Known gap: a PC suspend longer than an
   hour inside a window lets one cold message through, since the process start is older than the last turn while the cache
   has expired.
   A window switched on while the cache is already cold does not pass. The mod's answer to `/keepwarm` then says "The cache
   is cold now" (in a local command's output in the transcript). `analyze()` sets `armedCold` when such an answer comes
   after the last main-chain assistant entry. A later answer without the sentence does not clear it; only a new turn does.
   With `armedCold`, `decide()` gives no "kept warm" pass, and the normal rule applies. The sentence in an assistant or
   user message is ignored.
   Known gap: the mod's spend limit ("Ping floor") can stop pings in a long window while the window stays open. It does not
   apply to models the mod has no price for, such as Opus 5.6 in version 2.4.2, so there the pings continue.
4. **`/keepwarm [length|status]`** in a folder topic, or in General like `/close` (a reply). Length is `90m`, `8h`, `2h30m`, from
   1 minute to 24 hours. Bare means status. stolik types the command in the session's tmux pane and relays the mod's answer.
   - Only a claude session in tmux. Refused, with the reason, when the session is in a turn or its prompt holds unsent
     text (a dim suggestion does not count) or shows a dialog.
   - `off`, `always` and `every` are not forwarded: `off` would switch it off for every session.
5. **Always 4h** is the mod's own setting (`/keepwarm always 4h`, typed once). It is not in stolik's code.

**Costs.** Idle claude sessions stay open about 4-5 hours instead of 1. The mod has no price row for Opus 5.6, so its spend
limit does not apply there: each idle session gets all its pings, about 4 per window.

**Open.** Idle compaction (100k+) may still compact a chat that is being pinged. To be seen on a real break after deploy.
