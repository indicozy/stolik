# Keep a chat's prompt cache warm (2026-12-29)

After an hour idle, the next message makes Claude read the whole chat again without the cache. The owner wants chats to stay
warm over breaks. The owner decided: always on for 4 hours, and a command that keeps one chat warm for up to 24 hours.

## What exists

The `cache-tax` mod sends a ping after every 50 idle minutes, from a fork of the session. In a test on 2026-12-29, a ping read
55k tokens from the cache and did not change the transcript.

The mod keeps one window per session in `~/.claude/plugins/store/cache-tax_*.json`, as `"deadline:<session id>": <epoch ms>`. It
deletes the entry when a ping fails. A deadline in the future does not prove that the cache is warm. The mod opens a new
window when a session is resumed, and a killed process leaves its window behind.

## Approaches

1. Drive the mod from stolik. This needs little code and uses a tested pinger. Picked.
2. Write our own pinger. This needs more code for the same result.
3. Only switch the mod on. stolik would still close the session after 60 idle minutes, and the pings would stop.

## Design

1. **Reader.** `keepwarmUntil(home, sessionId)` in `src/adapters/keepwarm.ts` returns the deadline or null. It returns null for a
   missing file, bad JSON, a bad value, or a deadline more than 168 hours and 5 minutes ahead. It never throws.
2. **Idle close.** A session with an open window counts as busy (`idleVerdict`, reason "keepwarm"), so it gets no warning and
   is not closed. The router reads the window on each check and does not cache an open one, because pings do not change the
   transcript.
3. **Cost guard.** `decide()` lets a message through as "kept warm" when all of these are true:
   - The window is open.
   - The session's process started before the last turn (`startedAt <= analysis.lastAt`). `sessionStartedAt()` reads the start
     from `~/.claude/sessions/<pid>.json`. If the start is not known, the normal rule applies.
   - Nobody switched the window on while the cache was cold. In that case the mod's answer says "The cache is cold now".
     `analyze()` finds that answer in the transcript and sets `armedCold`. Only a new turn clears it.
4. **`/keepwarm [length|status]`.** It works in a folder topic, or in General as a reply. The length is 1 minute to 24 hours, for
   example `90m`, `8h` or `2h30m`. Without a length it shows the status. stolik types the command into the session's tmux
   pane and sends the mod's answer to the chat.
   - It works only for a Claude session in tmux. stolik refuses and says why when the session is in a turn, the prompt holds
     unsent text, a dialog is open, or the terminal is in scroll mode. A dim suggestion is not unsent text.
   - Before stolik presses Enter, it reads the prompt again. It presses Enter only if the prompt still holds its own text,
     so it cannot approve a dialog that just opened.
   - stolik does not forward `off`, `always` or `every`. `off` would stop keep-warm for every session.
5. **Always 4 hours.** This is a setting of the mod (`/keepwarm always 4h`, typed once). It is not in stolik's code.

## Costs

Idle Claude sessions stay open for about 4 to 5 hours instead of 1. Each idle session gets about 4 pings per window.

## Known gaps

- If the PC sleeps for more than an hour inside a window, one cold message can get through.
- The mod's spend limit ("Ping floor") can stop the pings in a long window while the window stays open. The limit does not
  apply to models without a price in the mod, such as Opus 5.6 in version 2.4.2.
- Not checked yet: Claude Code may still compact an idle chat of 100k tokens or more while the mod pings it.
