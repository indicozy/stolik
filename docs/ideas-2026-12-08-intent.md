# Ideas: help the agent understand the owner (2026-12-08)

From a read-only review of the stolik code by Fable, made on 2026-12-08 after the reaction and `reply_to` work.
Ranked by value per effort. (1) means stolik overall, (2) means the agent understanding the owner's intent.
Status: not decided. The owner will choose later.

## Top 3

1. **Inline the replied-to text, not only its id** (2), S. `Inbound.replyToText` is already captured
   (`src/adapters/chat/telegram.ts:411`), but only a new session's first prompt uses it (`withReplyText`,
   `src/router/handlers/inbound.ts:233`). A live session gets only `reply_to` and must run `stolik chat get`. Put a quote
   cut to about 500 characters in the body in `prepare` (`src/router/deliver.ts:40`). Keep the CLI for the full text and
   for chains. This fixes "do it" and "that one" on a reply without an extra tool call. It also works for replies to
   addon messages and messages of dead sessions.
2. **Give the agent the raw transcript and the unpolished flag** (2), S. Only `echo.clean` reaches the session
   (`src/router/deliver.ts:183-185`). `raw` goes only to the log, `unpolished` is dropped, and `stolik chat get` does not
   print `raw` (`src/cli/chat.ts:134`). Add `voice_raw` to the body when it differs, and `voice_unpolished` to the meta.
   Then the agent sees what the cleanup changed and can guess a misheard word.
3. **Accept edits as corrections** (2), S/M. Edits are refused: "Edits aren't forwarded. Send it again"
   (`src/router/handlers/inbound.ts:120`). On a phone, an edit is the natural way to fix a typo. Deliver the edit as a
   new message with meta `edit_of=<id>` and the body "correction of the earlier message".

## Rest

4. **Read Telegram partial quotes** (2), S. Nothing in `src/adapters/chat/telegram.ts` reads `msg.quote`. When the owner
   selects one line of a long answer and replies, pass that line as the quote of idea 1. That is the most exact
   "that one".
5. **Vocabulary for Whisper itself** (2), S/M. Whisper runs without a hint (`ml/worker.py:311`:
   `transcribe(path, vad_filter=True, beam_size=5)`). Only the cleanup gets the vocabulary (`src/router/voice.ts:40`,
   `src/addons/voice-cleanup/clean.ts`, at most 60 words: session, folder and prefix words). Pass the same list as
   `initial_prompt` or hotwords, and add a glossary file per project (repo terms, library names). This fixes names that
   are already wrong before the cleanup sees them.
6. **Tell the agent how the message reached it** (2), S. The meta has message_id, user, user_id, chat_app, voice,
   forwarded, ts and reply_to (`src/router/deliver.ts:41`, `:219`). Add `routed=topic|reply|only-active|name-match|picked`
   from the route handler (`src/router/handlers/route.ts`). When the route was a guess, the agent can ask before a risky
   action instead of acting on a message meant for another session.
7. **"Wrong one?" should withdraw the first delivery** (2), S. `pickSession` sends the message to the new session and
   edits the label (`src/router/handlers/route.ts:505-516`). The review found nothing sent to the first session. Send that
   session a short "the last message was for another session, ignore it". (The review read only this one function.)
8. **Recap for a new session in a topic** (2), M. With no live session, a topic message starts a new session that gets
   only the reply quote (`src/router/handlers/inbound.ts:263-271`). Add the last N log lines of that folder to the first
   prompt (`recentLines`, `src/cli/chat.ts:123`). This costs less than `--resume`, which reads the whole history again
   without the cache. It fixes "continue" after an idle close.
9. **Owner reactions as input** (1), M. `allowed_updates` has no `message_reaction`
   (`src/adapters/chat/telegram.ts:457`). A 👍 or 👎 on a bot message could answer a yes/no question or approve a plan,
   the same way rootgate prompts work now. Deliver it with `reaction_to=<id>` and the quoted text. The bot is already an
   admin.
10. **Interrupt for corrections** (1), M. It is already in the backlog (`docs/design-v3.md` §8). Give it a higher
    priority. A correction sent to a busy session only waits in the queue (§4.6, `send` in `src/router/deliver.ts:208`),
    so the agent finishes the wrong work first. A "stop and read this" button or word fixes that.
11. **Use or remove `s.history`** (1), S. `pushHistory` keeps six entries per session (`src/brain/sessions.ts:126`), and
    nothing reads them. Give them to the router addon's guess (`src/addons/router/route.ts`). Then "and also fix the
    footer" in General goes to the session that was just talking about it.
12. **Keep voice echoes after a restart** (1), S. Echoes are in memory only, at most 200 (`src/router/voice.ts:12`). After
    a router restart, the raw toggle says "Expired", and prefixes read from the raw text (`voiceRawTranscript`) are lost.
    Read them from the chat log instead.

## Already done (dropped from the list)

Reply routing to the right session (`topicSessionFor`, `src/router/topics.ts:185`), the saved message map, the voice
echo with its raw toggle, forwarded messages as data, routing by name with "wrong one?", and the reactions that follow a
message's life.

## Suggested order

Ideas 1, 2 and 4 together are one small change in `prepare`, on top of the `reply_to` work (commit c7d169f).
Then ideas 3 and 9.
