---
name: stolik-chat
description: Read the owner's stolik chat history: the message they replied to (meta reply_to), a message by id, or recent messages. Use when a channel message has reply_to, or the owner refers to an earlier chat message.
---

# stolik chat

Read the chat log with the `stolik chat` command. It only reads. It never sends anything.

## When a channel message has reply_to

The owner replied to an earlier message. Read that message first:

    stolik chat get 7068

The id is the `reply_to` value from the channel meta. It works as `7068` or `tg:7068`.

## Read a message by id

    stolik chat get tg:7068

Exit code 1 and "not in the chat log" means the id is not in the log.

## Read a t.me link

A t.me link to the home chat (`https://t.me/c/<n>/<msg>`) reads the same as an id: `stolik chat get https://t.me/c/<n>/<msg>`. A link to another chat is refused, since the log holds only the home chat. The router already inlines up to three home-chat links of a message as `[linked #<n>: "..."]`, so only read a link yourself when it is not inlined.

## Follow the reply chain

    stolik chat get 7097 --chain 2

Prints the message, then the one it replies to, then the next one up. Up to 10 steps.

## Read recent messages

    stolik chat recent -n 10

Prints the last messages, oldest first. Each text is cut to 500 characters.

## Filter recent messages

    stolik chat recent --session proj --since 2h

Only messages of one session, from the last two hours.

    stolik chat recent --grep "skill" --full

Only messages that contain "skill" (any case). `--full` prints whole texts.
