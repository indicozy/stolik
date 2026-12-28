# Plan: a short id on every chat

Asked by the owner on 2026-12-26: a closed chat and a new one in the same folder must be distinguishable.

Messages show `[vault-k3f]` instead of `[vault]`.

- The id is 3 characters derived from the backend session id (sha256, alphabet `23456789abcdefghjkmnpqrstuvwxyz`, no 0 1 i l o).
  Nothing is stored. It survives a router restart, /resume keeps it, a new chat and /clear get a new one.
- No session id yet (before the first hook, or a backend that sends none): the bare name.
- `Session.name` does not change: routing, `to`, `/close`, the message map, logs and topics match on it.

## Code

`src/brain/sessions.ts`: `chatId(backendSessionId: string): string`, and
`labelOf(s: Pick<Session, 'name' | 'backendSessionId'>): string` = `name` or `name-id`.

Use `labelOf(s)` for text the owner reads:

- `src/router/send.ts:74` (formatForSession)
- `src/router/close.ts:49`, `:73`, the names in `stillOpenHere` (:79; check its other callers), and the idle warning (:228), which becomes
  `💤 [label] Closing this session in 5 min (idle N min).`
- `src/router/topics.ts:67`
- `src/router/handlers/ask.ts:89`, `:108`, `:110`
- `src/router/handlers/socket.ts:236` (permissionPromptText)
- `src/router/handlers/route.ts:206`, `:285`, `:405`, `:457`, `:475`, `:535`
- `src/router/state.ts:274` (buttons), `:572` (/list), `:220` (reply to a dead session: id from the message entry's `ctx`,
  `<sessionId>:<epoch>`, where the session id can be the text `null`; add an optional field to the dead ReplyRef in msgmap.ts)
- `src/brain/resume.ts` resumeLabel: ` · k3f` after the folder, for `engine: 'claude'` only

`src/router/deliver.ts` shortQuoteText strips `[label] ` and also the old `[name] `.

Leave alone: logs, audit events, chat log targets, topic names, `telegram-direct.ts`, `discord-direct.ts`, name matching.
