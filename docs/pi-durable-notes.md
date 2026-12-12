# pi-durable 1.8.0: API notes for stolik's pi engine

Source: the package README and `dist/*.d.ts`, read 2026-12-10 (copy at
`~/Documents/projects/pi-durable-playground/node_modules/@earendil-works/pi-durable`). Working example: the playground's
`run.ts` (provider for Basalt, open, submit, wait, resume). The API is experimental: pin every package to exactly 1.8.0.

## Packages
- `@earendil-works/pi-durable` 1.8.0 (engines.node >= 22.19). Import directly too, pinned 1.8.0:
  `@earendil-works/pi-ai` (models, providers), `@earendil-works/chord` (`BACKGROUND_CONTEXT` from `chord/context`),
  `@earendil-works/pi-schema` (`obj`, `str`, `num`, `Static`).
- Storage: `openNodeSqliteStorage(path)` from `pi-durable/storage/sqlite/node`.
- Env for tools: `NodeExecutionEnv` from `pi-durable/env/node`; `Harness.open(storage, { models, registry, env: ({cwd}) =>
  new NodeExecutionEnv({ cwd: cwd ?? process.cwd() }) }, ctx)`. Without env, tools return errors. `readOnly: true` opens a
  viewer.
- Provider: `createModels()`, `createProvider({...})`, `openAICompletionsApi()` from `pi-ai/api/openai-completions.lazy`
  (as `run.ts:23-51`).

## Tools
- `defineTool({ name, description, parameters: obj({...}), execute(args, api, ctx), replay?: 'safe'|'unsafe' })`
  from `@earendil-works/pi-durable`; default replay is `unsafe` (an interrupted call gets an `interrupted` error result on
  reopen, never re-run). Return `{ output: [{ type: 'text', text }], isError? }`; a throw becomes an error result.
- Group tools with `defineExtension({ name, tools: [...] })`, then `registry.install(ext)`; `createRegistry()`.
- `pi-durable/tools`: `createReadTool, createWriteTool, createEditTool, createBashTool, CodingTools`. Read-only = install
  only `createReadTool()` (never `CodingTools`).

## Conversations
- `harness.root(ctx, { agent: { model: { provider, modelId }, cwd, instructions } })`: created on first use, the same root
  after reopen. `instructions` is the system prompt text.
- `root.submit({ type: 'input', content, whenBusy: 'steer' }, ctx)` → submission; `sub.wait(ctx)` →
  `{status: 'done', answer}` or `'unanswered'`. `root.abort(ctx)` stops the run, withdraws queued input, resolves when
  idle.
- Busy: `const w = await root.watch(ctx)`; `w.start(async (call) => { if (call.kind !== 'value') return; const live =
  call.value.docs['pi.live'] })`; busy = `live.run !== undefined`; `live.runFailure` = `{reason, detail}` when a run ended
  without an answer. `await w.stop()`.
- After a crash: `await harness.inspect(ctx)` → `{ submissions }` = unsettled (queued or placed) submissions, read-only.
  `harness.resume()` continues unfinished work. Failed run: `root.submit({ type: 'continue' })`.
- Listing for /resume: `harness.commit(tx => tx.scanConversations({ order: 'descending' }, limit, cursor), ctx)`; with one
  SQLite file per stolik session, listing the files under `<stateDir>/pi/` is simpler.
- `harness.close(ctx)` at exit.
