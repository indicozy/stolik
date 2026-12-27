# Lost replies: a topic reply must never go to a session that cannot receive it

2026-12-27. Drops seen: 11-22 08:44, 11-29 20:27, 12-20 13:40, 12-20 19:06, 12-27 17:12 and 19:32.

## Causes

1. `tg-notify` from a systemd job sends `claudePid: null`. `isInteractive(null)` is true, so `onNotify`
   (src/router/handlers/socket.ts) calls `registry.upsertFromHook`, which creates a pid-less session with no channel.
   It lives for NULL_PID_TTL_MS (2 h). `routeToTopic` (src/router/handlers/inbound.ts) counts it as live, so the reply
   goes to it ("not connected") and the start-a-session branch never runs.
2. After `/close`, the closing session stays in the registry until its process ends. A message in that time goes to it.

## Changes

1. `routeToTopic`: the candidates are the folder's sessions with `hasChannel` that are not in `router.closing`. A session
   with a channel that is disconnected for a moment stays a candidate (a router restart: it registers again).
   With no candidate the existing start branch runs (quota gate and settings as before).
2. `onNotify`: a notify with no pid uses the session it can be attributed to (the rules of `Registry.claim` for a pid-less
   hook), else a `detachedSession`; it never creates a registry entry. A notify with a pid is unchanged.
   `Registry.claim` itself does not change.
3. `notConnected` text: "Not delivered: <name> is not connected right now. Send it again in a moment."
4. General chat (`handleInbound` → `routeInbound`, `resolveMsgRef` with `registry.list()`): a reply to a session message, or a name, must not
   resolve to a session with no channel or a closing one.

## Tests (written first, seen failing)

- pid-less notify in a folder topic, then a reply to it: one start, no "not connected", the first prompt has the quote.
- the same notify leaves the registry empty; two notifies in a row both get delivered.
- a topic message while the only session is closing starts a new session.
- a topic message with a ghost and a connected session goes to the connected one.
- a session with a channel, disconnected: the notice, no start.
- General: a reply to a pid-less notify is not answered with "not connected".
