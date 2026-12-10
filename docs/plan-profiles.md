# Plan: profiles, backends and a third engine (pi-durable)

Branch `feat/profiles`, worktree `/home/indicozy/Documents/projects/stolik-wt-profiles`. Design and facts:
`~/Documents/projects/master/research/stolik-multi-engine-fable.md` (Part A = facts with path:line, last section = the
owner's 18 decisions, 2026-12-10). This plan turns those decisions into stages. Each stage is one green, committed step.

## Ground rules for every stage

- Work only in the worktree. The live router runs `dist/` of the main checkout (`stolik.service`); never build there,
  never restart the router, never edit `~/.config/stolik/config.json`. No push, no merge.
- Claude flows must not change (2026-11-20 constraint, `docs/design-v3.md:149-155`). The only expected snapshot change
  is `test/snapshots/help.txt` and new start-message text.
- Heavy commands pinned: `CARGO_BUILD_JOBS=12 $(ai-resources prefix) npm test`, `$(ai-resources prefix) npx tsc -p .`.
- Tests never touch real Basalt or a real model server: backends are tested against a fake HTTP server in the test.

## Defaults taken by Claude, not decided by the owner

Fable's recommendations, used where the owner was not asked. Listed in the morning report for veto.

1. Profile schema shape (O2b): engine-tagged; pi needs its own endpoint block because pi-durable has no config file.
2. Backend start failure or desk mode: refuse and offer a `[Start on <default profile>]` button.
3. Mode flips to desk while stolik's backend runs: warn once in chat with a `[Stop <backend>]` button. Nothing is
   stopped automatically.
4. Conflicts (another Basalt holds the card, `run-qwen4.sh` exit 5): relay the script's message. No `conflicts` key.
5. stolik stops only a backend it started. A backend already healthy at /new is used and never stopped by stolik.
6. "Through ai-resources" (decision 3) is a per-backend `launchPrefix` argv in config (default none), plus stolik's own
   desk check through `platform.resourceMode()`. stolik is public, so nothing hardcodes `ai-resources`. The owner's
   `run-qwen4.sh` already wraps itself, so its backend gets no prefix.
7. The 5-minute grace is `graceMinutes` per backend, default 5.

## Config (new keys; all optional, old configs load unchanged)

```jsonc
{
  "defaultProfile": "claude",            // absent: from defaultAgent (claude|opencode), as today
  "profiles": {
    "qwen-local": {
      "engine": "opencode",              // "claude" | "opencode" | "pi"
      "model": "basalt-qwen4/Qwen4 35B A3B",  // free text, 1..200 chars, no control chars
      "backend": "basalt-qwen4",
      "aliases": ["qw"],                 // prefix words: "qw stolik: fix tests"
      "quota": "none"                    // "claude" | "none"; default: claude for engine claude, else none
    },
    "pi-qwen": {
      "engine": "pi",
      "model": "Qwen4 35B A3B",
      "backend": "basalt-qwen4",
      "pi": { "baseUrl": "http://127.0.0.1:8081/v1", "contextWindow": 131072, "maxTokens": 8192,
              "apiKeyEnv": null, "autoResume": false }
    }
  },
  "backends": {
    "basalt-qwen4": {
      "start": ["/mnt/ai_models/llm-bench/serve/run-qwen4.sh"],   // argv, never a shell string
      "stop": null,                       // null: SIGTERM the process group stolik started
      "health": "http://127.0.0.1:8081/v1/models",
      "launchPrefix": [],                 // e.g. ["ai-run","nice","-n","19"]
      "desk": "refuse",                   // "refuse" | "allow"
      "maxSessions": 2,
      "graceMinutes": 5,
      "startTimeoutSec": 180
    }
  }
}
```

- Names (profile, backend, alias): `/^[a-z0-9][a-z0-9-]{0,31}$/`. Aliases must not clash with built-in prefix words
  (`src/brain/prefixes.ts`), router commands (`src/router/state.ts:67`) or each other: a load error that names both.
- A profile's `backend` must exist; `pi` engine requires the `pi` block; `env` (string map) is allowed only for claude.
- Implicit profiles: `claude` = `{engine: claude, model: claudeModel}` and `opencode` = `{engine: opencode, model:
  opencodeModel, aliases: ["oc"]}` exist unless the user defines those names. `OPENCODE_MODEL_RE` (`src/config.ts:207`)
  allows spaces in the model part (anything printable after `provider/`).
- Config is still read once at router start (no reload).

## Stages

### Stage 1. Profiles in config (pure)
Schema above in `src/config.ts`; a pure module `src/brain/profiles.ts`: `resolveProfiles(cfg) -> {profiles, backends,
defaultName}`, `profileByWord(word)`, the implicit profiles, the clash checks. Relax `OPENCODE_MODEL_RE`. Tests in
`test/profiles.test.ts` and update `test/opencode-config.test.ts`. No behaviour change.

### Stage 2. StartSpec port
`AgentKind` gains `'pi'` (`src/ports.ts:21`). `AgentBackend.startSession(spec: StartSpec)` with `{project, dir,
profile: ResolvedProfile, readOnly, resumeId?, spawnToken}`; each adapter builds its own argv (`--model`, `--permission-mode
plan`, `--resume` for Claude; JSON model + `plan` agent for opencode). The router stops building engine argv
(`src/router/spawn.ts:122-125, 253`, `src/router/handlers/route.ts:30-36`). `spawnFor` takes a profile name (default:
`defaultProfile`); `Session` records `profile`. `/model` keeps overriding the model of claude-engine profiles only.
opencode's model comes from the profile, not from the constructor (`src/app.ts:191`). Fakes in `test/helpers/fakes.ts`.
All existing tests green with unchanged Claude argv.

### Stage 3. Chat UX
`/new @name [text]` in a topic; `new <project> @name: …` in General; alias words as prefixes (`oc` stays); `/new` with no
profile in General shows `[<default> full] [<default> read-only] [Other…]`, Other lists profiles (callback data = index,
64-byte limit; replaces the fixed `(ro|full|oro|ofull)` grid at `state.ts:307-311, 355-356`). Unattended starts
(auto-start, plain topic message, `to <folder>:`, addon starts) use the default profile. New `/profiles`: name, engine,
model, backend and whether its health URL answers. Start message names the profile. Decision 7: each engine declares
capabilities (`src/…/capabilities.ts`); at start, list once what the profile's engine lacks (approvals, photos,
/compact, resume…). Help text through the humanizer.

### Stage 4. Backends and gates
`src/router/backends.ts`: registry keyed by backend name. `acquire(name, sessionKey)` → health GET (2 s timeout); if
down: refuse in desk mode when `desk: refuse` (`platform.resourceMode()`); refuse when `maxSessions` reached; else spawn
`launchPrefix + start` detached in its own process group (stdout/stderr to `<stateDir>/backends/<name>.log`), poll
health every 2 s up to `startTimeoutSec`, on exit before healthy relay the last log lines. Record pid +
`startedByStolik` in the store so a router restart finds it again (health URL + pid). `release(name, sessionKey)` on
session close; when the count hits 0 and stolik started it, stop after `graceMinutes` (stop argv, else SIGTERM to the
group, SIGKILL after 15 s); a new acquire within the grace cancels the stop. On start failure: the refusal message plus
`[Start on <default>]`. Desk flip with a stolik-started backend running: one warning with `[Stop <name>]`. Quota gate per
profile (`route.ts:137-149` only for `quota: claude`). Folder trust unchanged for all engines (`spawn.ts:113`). Tests
with a fake HTTP server and a fake start script in a temp dir; fake clock for the grace.

### Stage 5. Parity floor: turn state and idle close for opencode
The opencode adapter reads opencode's event stream (facts in the stage brief) and emits `user-prompted` / `turn-ended`
`AgentEvent`s; `idleCheck` (`src/router/close.ts:111-121`, `src/brain/idle.ts:77`) asks the session's backend for
busy/idle and last activity instead of requiring a Claude transcript. Claude's path unchanged. Tests with a fake
event stream.

### Stage 6. pi-durable engine
- Optional dependency `@earendil-works/pi-durable` pinned `1.8.0` (exact) plus what the playground needed
  (`~/Documents/projects/pi-durable-playground/package.json`). Engine reported "not available" when it does not load.
- Host script `src/adapters/agent/pi-host.ts` (built to dist) runs in tmux `pi-<project>`: opens
  `<stateDir>/pi/<sessionId>/session.sqlite`, builds the provider from the profile's `pi` block (as the playground's
  `run.ts:23-51`), registers on the router socket with `agent: 'pi'` and the spawn token (`socket.ts:103-126`), turns each
  inbound into `root.submit` (`whenBusy: 'steer'`), reports turn start/end, logs to its tmux window.
- Tools: pi's coding tools (read-only profile or read-only start: `read` only) plus native `reply`, `read_message`,
  `close_session` that send the same protocol messages as the channel script; replay-unsafe. Instructions from
  `opencode/skills/stolik/SKILL.md`.
- Lifecycle: `/close` and idle-close call `root.abort()` then exit. If the host dies with work unfinished (sweep finds the
  pid gone, or at router start), post "pi run in <project> was interrupted" with `[Resume]`; `autoResume: true` resumes
  without asking (still subject to Stage 4 desk/backends). `/resume` lists pi conversations next to Claude transcripts
  (`listTranscripts`; `spawn.ts:233-257` stops hardcoding Claude).
- Reconnect: copy the channel's loop (`src/adapters/channel/channel.ts:147-172`: backoff 1 s→15 s, fresh `register` with
  `STOLIK_SPAWN_TOKEN` on every connect). The router adopts a re-registering pid after a restart (`src/brain/sessions.ts:191-215`).
- Tests: the host against a fake OpenAI-compatible server (no Basalt), registration, reply tool, abort on close.

### Stage 7. Docs and report
README section on profiles and backends (humanizer pass), `docs/example-profiles.jsonc`, `doctor` lists profiles and
checks each engine's binary/dependency. Final review of the whole branch diff.

## Not in v1
Mid-session switching, editing profiles from chat, chat approvals for pi (first follow-up, `beforeTool` gate), turn-idle
backend stop, profiles for addons (modes, digest), Codex and raw endpoints.

## Verified facts (2026-12-10)

- opencode 2.2.6 `POST /api/session` accepts `model: {providerID: "basalt-qwen4", id: "Qwen4 35B A3B"}` (HTTP 200).
- opencode turn state: SSE `GET /api/event` (Basic auth, global across sessions, volatile: reconnect and re-sync with
  `GET /api/session/active` → `{data: {<sessionID>: {type: "running"}}}`, absent = idle). Events carry `data.sessionID`:
  `session.execution.started` (turn start), `session.execution.succeeded|failed|interrupted` (turn end), `session.idle`,
  `session.status {status: {type: "idle"|"retry"}}`. Spec at `GET /openapi.json`.
- Channel reconnect after a router restart works (see Stage 6 note).

## Stage 6 design (decided 2026-12-10, API facts in docs/pi-durable-notes.md)

- 6a1 host. `package.json` optionalDependencies, exact: `@earendil-works/pi-durable`, `pi-ai`, `chord`, `pi-schema`
  all `1.8.0`; `engines.node` unchanged (the pi engine checks `process.versions.node >= 22.19` itself).
  `src/adapters/agent/pi-host.ts` is a node entry script. Input: env `STOLIK_SPAWN_TOKEN` and `STOLIK_PI_SPEC` (JSON:
  `{ cwd, stateFile, model, readOnly, pi: {baseUrl, contextWindow, maxTokens, apiKeyEnv}, instructions }`). It loads
  pi-durable with dynamic `import()` (a missing package prints one clear line and exits 3), opens the SQLite file, builds
  the provider (`run.ts:23-51` shape, provider id `stolik`), installs read-only or coding tools plus a `stolik` extension
  with `reply`, `read_message`, `close_session` (replay unsafe). It connects to the router socket like the channel script
  (`src/adapters/channel/channel.ts:147-172`: same socket path helper, backoff 1 s → 15 s, fresh `register` on every
  connect) with `{ t: 'register', claudePid: null, agent: 'pi', agentPid: process.pid, cwd, spawnToken }`. Each
  `{ t: 'inbound', content, meta }` becomes `root.submit({ type: 'input', content: <header + content>, whenBusy: 'steer' })`
  (header text as opencode's, `src/adapters/agent/opencode.ts:297-308`). A watch on `pi.live` sends
  `{ t: 'turn', busy, at }` on every busy change. SIGTERM / a `close`: `root.abort`, `harness.close`, exit 0.
  The pure parts (spec parsing, header, tool handlers given a send function, busy diffing) live in
  `src/adapters/agent/pi-core.ts` so they test without pi-durable.
- 6a2 engine. `src/adapters/agent/pi.ts` `PiBackend implements AgentBackend`: `startSession(spec)` runs tmux `pi-<project>`
  with `node <dist>/adapters/agent/pi-host.js` and the env above (`stateFile = <stateDir>/pi/<project>-<token8>.sqlite`);
  `killSession` sends SIGTERM to the host (then tmux kill); `activity(key)` from the `turn` messages; `answerPermission`
  false; `available()` = node version ok and `import.meta.resolve('@earendil-works/pi-durable')` works. `src/app.ts`
  registers it as `agents.pi` only when available. Router socket handler accepts `agent: 'pi'` like opencode and routes
  `{ t: 'turn' }` to the backend. Profile instructions text = `opencode/skills/stolik/SKILL.md`.
- 6b lifecycle. Close and idle-close = SIGTERM (abort). Crash: the sweep finds a pi session's host pid gone without a
  close → post "pi run in <project> was interrupted." with `[Resume]` (or resume at once with `pi.autoResume`); a resume
  starts a host on the same `stateFile` with `resumeId` set (the host calls `harness.resume()` and does not submit).
  `/resume` lists `<stateDir>/pi/*.sqlite` newest first next to Claude transcripts.

## Status at hand-off (2026-12-10)

The build differs from this plan in two places. A desk-mode refusal sends a text hint ("Send /new @<default> ...") instead of a fallback button. The desk-flip warning sends a `/backends stop <name>` hint instead of a [Stop] button. Owner decision 12 (the `readOnly` profile flag) is built in 3a58e59.

Review fixes and open items, from the Fable review:

Fixed with regression tests: H1 (backend half: no grace after restore), H2, H3, H4, M1, M2, M3, M4, M7, M8 (plus: an
unknown @word is plain text unless the config defines profiles), M9, M10, L1, L2, L3, L4, L9. Commits de51d83, 752983e,
8521092, ed3fead, f682d8d, 8deeb03. Two more restore bugs found by the tests (negative pid; probe before start-time
check) were fixed in 8521092.

Open (not fixed):
- H1 session half: after a router restart, sessions that register again do not re-acquire their backend and their
  profile reads as `claude`. With the fix above the backend is no longer stopped under them; it is stopped only after a
  new session on it ends, or by /backends stop.
- M5: pi records are memory only; after a router restart /resume can list a live pi state as ended.
- M6: opencode event stream retries forever after its serve died; no stream after a router restart (no idle close).
- L5, L6 (by design), L7 (pi in a folder with a space or non-ASCII name), L8, L10, L11.
- Topic start with a pi default profile and no pi engine refuses instead of falling back to claude (auto-start falls
  back).
- A backend runs in the router's cgroup (inherits the unit's CPUAffinity and Nice); run-qwen4.sh moves itself to its own
  scope through ai-run.
