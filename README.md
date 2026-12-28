![How stolik works](docs/how-stolik-works.png)

# stolik

stolik connects the Claude Code sessions on your machine to Telegram and Discord. Each project gets its own topic, so you can follow several sessions at once. From your phone, you can approve or deny tool calls, send voice notes, and answer questions Claude asks.

One install uses one chat app: Telegram or Discord, chosen at setup with `--chat`.

stolik runs as a router on your machine, next to your sessions. It does not run in the cloud.

## Requirements

- Linux or macOS
- Node.js 22.13 or newer
- tmux
- Claude Code

## Install

See the [install guide](https://stolik.indicozy.dev/docs/install/).

Each answer has a **Status** button. Tap it for a popup that shows if the session is working, idle or waiting for you, what it does now, and its newest answer. To close a session, send `/close`. Set `statusButton` to `false` in the config to turn the button off.

## opencode

stolik can also run opencode sessions. To start one, send `oc <project>: <message>` in the chat. `oc`, `opencode` and `new oc` work the same way. The new-session buttons then include `opencode` (full access) and `opencode plan` (read-only), next to the Claude Code buttons. Each opencode session runs its own `opencode serve` in tmux. The owner's chat messages go to that server as prompts.

Set the model with `opencodeModel` in the config, as `provider/model`, for example `openrouter/qwen/qwen3-coder`. When it is null, opencode uses its own default. To make opencode the agent of the sessions the bot starts, set `defaultAgent` to `opencode`.

## Profiles and local models

A profile sets how a session runs. It names an engine (`claude`, `opencode` or `pi`), a model and, optionally, a backend. A backend is a local model server that stolik starts when a session needs it. A config without profile keys works as it did before profiles existed.

Define profiles under `profiles` in the config, and set the default with `defaultProfile`. The file [docs/example-profiles.jsonc](docs/example-profiles.jsonc) has a full example.

To pick a profile for a new session:

- Send `/new @name` in the chat, or `new <project> @name:`.
- Start the message with an alias. With the alias `qw`, `qw stolik: fix the tests` uses that profile.
- Press **Profile…** on the launch buttons. It lists every profile that can run.

`/profiles` shows each profile with its engine, model and backend, and whether the backend's health URL answers.

Set `readOnly: true` on a profile to start its sessions read-only. No button or command can start such a profile with write access.

Each backend has these settings:

- `start` is the command that starts the server. A backend with `start` also needs `health`.
- `health` is an `http://` or `https://` URL. stolik polls it until it answers with a 2xx status. For Basalt, use `/health`: it answers 503 while the server registers its models.
- `maxSessions` sets how many sessions may use the backend at once. The default is 2.
- `graceMinutes` sets how long the backend runs after its last session ends. stolik then stops it. The default is 5.
- `desk` sets what happens in desk mode. `refuse` (the default) keeps stolik from starting the backend. The reply names the default profile, so you can start that one instead. `allow` starts it anyway.
- `startTimeoutSec` sets how long a start may take. The default is 180.

`/backends` shows the state of each backend. `/backends stop <name>` stops one. stolik stops only the backends it started. A backend that was already running stays up.

The engines:

- `claude` runs Claude Code. It is the default.
- `opencode` runs opencode. Write the model as `provider/model`.
- `pi` runs pi-durable, with the endpoint from the profile's `pi` block. It needs Node 22.19 or newer and the optional pi-durable packages at version 1.8.0. Run `npm install` in the stolik folder to get them.

Sessions on opencode and pi cannot approve or deny tool calls from the chat.

A pi session keeps its work in a state file. If its process dies without a close, the chat gets a message with a **Resume** button. Set `autoResume: true` in the profile's `pi` block to resume at once. stolik resumes the same session at most twice in 10 minutes. After that it sends the **Resume** button. `/resume` lists pi sessions next to Claude ones.

Old keys still work. `opencodeModel` sets the model of the built-in `opencode` profile. `defaultAgent` sets the default when `defaultProfile` is not set. `stolik doctor` lists the profiles and checks each engine and backend.

## opencode desk

Sessions you start at the desk show up in Telegram by themselves. Run `opencode` in a folder that Claude trusts, or in one listed in `opencodeFolders`, and start a turn. With `opencodeDesk` set to `auto` (the default), stolik attaches the session and gives it a topic. With `manual`, only `/oc` attaches sessions. With `off`, the desk does not run.

`/oc` lists your recent sessions. Tap one to attach it. stolik posts the session's last reply. Messages you write in its topic go to the session as prompts. While you are away, each turn's final text comes back to the topic. A turn you start from the chat always comes back. `/close` detaches without stopping the session. Continue at the desk with `opencode -s <id>`.

The desk has limits. There is no `reply` tool yet, so files do not go out and the session cannot write to you mid-turn. Image paths in the final text are attached. Approvals cannot be answered from the chat yet. Usage and cost are not shown.

## License

Apache-2.0, see [LICENSE](LICENSE).

Not affiliated with Telegram, Discord or Anthropic.
