# Marcode daemon

The daemon is a detached background process that owns one workspace's host: the same `createHost`
the TUI would otherwise run in-process, plus a local socket that clients attach to. Because the
agents run in the daemon rather than in the client, quitting the TUI no longer stops them, and the
next client to attach sees the same sessions still running.

There is one daemon per workspace directory (`~/.marcode/workspaces/<slug>`). The TUI and the
VS Code extension both attach to it, so a session running in one is live in the other. When a client
cannot use the daemon it runs its own host and shows daemon-owned sessions read-only
("Running in daemon (pid …)"), the same as any other foreign lease.

## Lifecycle

- **Spawn.** When the TUI starts and finds no live daemon, it takes the spawn lock, starts
  `marcode daemon --serve --workspace-dir <dir> --root <git root>` detached (the compiled binary
  runs itself; under Bun the script re-runs its own entry), and attaches once `daemon.json` appears.
  Two clients starting together produce one daemon: the second waits on the lock and attaches.
- **Attach.** The client reads `daemon.json`, checks the pid, connects and sends `hello` with the
  token. The daemon answers `welcome` and then serves the client exactly like the in-process router.
- **Reconnect.** If the link drops, the TUI shows "Reconnecting to the background host…", retries
  with backoff (respawning if the daemon is gone), re-hydrates and re-sends the panes it shows. A
  prompt or draft typed while reconnecting is queued and delivered after the reconnect. After a
  daemon crash, sessions restored from disk come back `idle`; a turn the crash cut short is not
  resumed or marked. After the retries run out it shows
  "Lost the background host; restart marcode".
- **Stopping.** A daemon that stops first closes its socket, then saves its sessions, which can take up to 10 s.
  Meanwhile `daemon.json` carries `stoppingAt`, and clients wait for it to go before starting another daemon, so the new
  one never loads half-saved sessions.
- **Idle exit.** With no attached client and no busy session for `daemon.idleMinutes`, the daemon
  exits. Busy means any session not `idle` and not `error`: a running turn, a pending approval, or
  a background task the provider still reports (see [Provider caveat](#provider-caveat)). Exiting
  releases the leases and removes `daemon.json`.
- **Upgrade.** A client compares its `PROTOCOL_VERSION` with the daemon's.
  - Same version: attach.
  - Daemon older and idle: the client asks it to shut down, waits for it to exit, and spawns its own.
  - Daemon older and busy: left alone; the client falls back to in-process.
  - Daemon newer: never replaced; the client falls back and says to update.
- **Config change.** `daemon.json` records a signature of the `config.json` the daemon started
  with. A client whose `config.json` differs replaces an idle daemon the same way as an older one;
  a busy one is attached anyway, with the notice "The background host is running with an older
  config.json; run `marcode daemon --stop` once sessions finish". This check runs only when a client
  starts; a reconnect attaches to whatever daemon it finds.
- **Unresponsive.** A daemon whose record is live but that accepts and never answers is waited on
  and never replaced. Only a refused connect (nobody listening) marks a record stale.

## VS Code extension

- **Spawn.** The extension runs its own copy of `dist/daemon.js` (see Runtime copy) with `process.execPath` and
  `ELECTRON_RUN_AS_NODE=1`, detached, logging to `daemon.log`. Checked against VS Code's Electron 42 / Node 24:
  the bundle starts, `node:sqlite` has FTS5, and `memory.sqlite` is created.
- **Runtime copy.** VS Code deletes the old extension folder on update, while a busy daemon keeps running and loads the
  Claude SDK and CLI on demand. So at activation the extension copies `daemon.js` and the SDK to
  `~/.marcode/runtime/<version>-<platform>-<arch>-<hash>` and spawns from there. The copy is copy-on-write where the
  filesystem supports it, otherwise about 330 MB. After connecting, copies not used for a day whose version no live
  daemon runs are removed. If copying fails, or in a development host, the daemon runs from the extension folder.
- **Connections.** One per surface: the sidebar at activation, and the Changes, Fleet and History tabs when they
  open or are restored. A window's mode (daemon or in-process) is decided once, by the sidebar connection.
- **Reload.** Closing or reloading a window closes its sockets only; running turns continue and the next window
  re-hydrates. A dropped link shows "Reconnecting to the background host…" in the sidebar, then
  "Lost the background host; reload the window" if the retries run out.
- **Fallback.** When the daemon cannot be used the window runs the host in-process and shows
  `Running without the background host: <reason>` once. `daemon.enabled = false` does the same silently.
- **Notices.** Daemon-side warnings, shell-profile noise and "provider update available" reach the sidebar of
  every attached window as `notify` / `shellNoise` acts, and are logged to `daemon.log`. Warnings raised before any
  window is attached appear only in the log.
- **Stale builds.** With the same protocol, an idle daemon whose app version is older than the client's is replaced;
  a busy one is attached with a notice; a newer one is never replaced. Dev or prerelease versions are left alone.
- **Settings the daemon cannot see.** `marcode.showCacheTimer` is stamped onto `hydrate` by the sidebar.

## Files

All in the workspace directory.

| File | Purpose |
|---|---|
| `daemon.json` | `{pid, endpoint, token, protocolVersion, appVersion, startedAt, configSignature, stoppingAt?}`, written atomically once listening, user-only permissions. Removed on clean exit |
| `daemon.lock` | Spawn lock (`O_EXCL`), held by the spawning client until the daemon answers; if it never answers in time the lock is kept until it goes stale, so a slow boot cannot get a rival. A lock whose pid is dead, or older than 30 s, is taken over |
| `daemon.lock.takeover` | Short-lived marker that serializes the takeover of a stale `daemon.lock` |
| `daemon.log` | The daemon's stdout/stderr and its own lines: `listening on …`, `shutdown requested`, `idle; exiting`, `stopped`, `startup failed: …`. With `marcode.debug` on when the extension spawns it (`MARCODE_DEBUG=1`, or set it yourself for the TUI), also the `[marcode:lifecycle]` turn and status trace |

The endpoint is `\\.\pipe\marcode-<hash>` on Windows and `<tmpdir>/marcode-<uid>/<hash>.sock`
elsewhere (directory 0700, socket 0600). The token in `daemon.json` is what authenticates a client;
default pipe ACLs are not relied on.

## Commands

| Command | Output | Exit code |
|---|---|---|
| `marcode daemon --status` | `running pid=… protocol=… started=…` or `not running` | 0 running, 1 not running |
| `marcode daemon --stop` | `stopped`, `not running`, `refused: busy` with the running sessions, `unreachable` or `not responding` | 0 stopped or not running, 1 otherwise |
| `marcode daemon --stop --force` | `stopped; interrupted: <sessions>`, or as above | as above |
| `marcode daemon --serve --workspace-dir <dir> [--root <dir>]…` | nothing; logs to `daemon.log` | what the TUI spawns; not meant to be run by hand |

`--status` and `--stop` act on the daemon for the current directory's git root. `--stop` refuses
while a session is busy; `--force` interrupts the running sessions and saves them. A daemon too old to know `--force` gets
SIGTERM, which is the same clean stop; on Windows it is left running. Both wait until the daemon has exited. An attached
VS Code window or TUI starts a new daemon right away, so with one open this is a restart.

In VS Code, **Marcode: Restart background host** does the same from the Command Palette, and asks first when sessions are
running.

## Config

In `~/.marcode/config.json` (see `config.md`):

| Key | Default | Effect |
|---|---|---|
| `daemon.enabled` | `true` | `false` makes the TUI run its host in-process, as before |
| `daemon.idleMinutes` | `10` | Minutes with no client and nothing busy before the daemon exits. A running daemon keeps the value it started with until it is replaced (see Config change) |

## Talking to the daemon from a script

A script can message sessions over the same socket without acting as a UI: connect, write one JSON line, read one JSON
line. There is no handshake. This protocol has its own version (`api`), so changes to the UI protocol do not affect it.

`endpoint` and `token` are in `daemon.json`, inside the directory under `~/.marcode/workspaces/` (or
`$MARCODE_HOME/workspaces/`) whose `workspace.json` has the repository's path. Paths there use forward slashes and are
lower-cased on macOS and Windows. No `daemon.json`, or a refused connection, means no daemon is running; a script
cannot start one.

```sh
info="$HOME/.marcode/workspaces/<dir>/daemon.json"
printf '{"api":1,"token":"%s","do":"list"}\n' "$(jq -r .token "$info")" | nc -U "$(jq -r .endpoint "$info")"
```

```js
import fs from 'node:fs';
import net from 'node:net';
import readline from 'node:readline';

export async function ask(daemonJson, request) {
  const { endpoint, token } = JSON.parse(fs.readFileSync(daemonJson, 'utf8'));
  const socket = net.connect(endpoint);
  socket.write(`${JSON.stringify({ api: 1, token, ...request })}\n`);
  for await (const line of readline.createInterface({ input: socket })) {
    socket.destroy();
    return JSON.parse(line);
  }
  throw new Error('no answer');
}

await ask(file, { do: 'send', session: 's-abc', text: 'The build is red' });
```

| `do` | Fields | Answer |
|---|---|---|
| `send` | `session`, `text` | `{ok:true}` once the session has taken or queued the message |
| `start` | `cwd` (absolute), `text`, optional `provider`, `model`, `effort`, `mode` | `{ok:true, session}` once the session exists and has the message |
| `list` | | `{ok:true, sessions}` |
| `close` | `session` | `{ok:true}`. Stops whatever the session is doing, then closes its pane; the conversation is kept |
| `watch` | optional `session` | `{ok:true, sessions}`, then one line per change until the script disconnects |
| `read` | `session`, optional `limit` (1 to 200, default 30) | `{ok:true, messages}`: the latest messages, oldest first |
| `models` | optional `provider` | `{ok:true, providers}`: what `start` accepts |
| `usage` | optional `provider` | `{ok:true, usage}`: how much of each plan limit is used |

A connection can carry several requests, answered in order. After `watch` it takes no more; use another connection.
`watch` sends `{"event":"changed","session":{…}}` for a new or changed session and `{"event":"removed","session":"s-abc"}`
for a deleted one. A session has finished when its `state` leaves `working`; with
another message still waiting, it can read `idle` for a moment between the two turns. Typing in the composer is not broadcast, so
a change of `draft` alone arrives with the next event.

A message is `{from, text, at}`, with `from` either `user` or `agent`. Tool calls, reasoning and `!` commands are left
out, and `read` looks no further back than the session's last 200 entries, tool calls included. While a session works,
its last message may be unfinished. Reading a session does not open it, and works for one owned by another host.

`models` gives `{provider, name, models, modes, defaultMode}` per available provider, each model as
`{id, name, efforts?, defaultEffort?}` and each mode as `{id, name, description}`. Left to itself, `start` takes the first
provider and its first model. A model without `efforts` takes no `effort`.

`usage` gives `{provider, name?, windows}`, each window as `{id, label, usedPercent, resetsAt?}`. It asks the providers
for fresh figures, so it can take a few seconds; after 15 it answers with the last known ones. A provider that reports no
usage has no entry.

A session is `{id, name, title, cwd, provider, state, parent?, pinned, draft, elsewhere}`. `draft` means the composer
holds unsent text; `elsewhere` means another Marcode host owns the session, so it takes no messages here. Subagents,
side chats and other devices' sessions are not listed. `state` is the first that applies:

| `state` | Meaning |
|---|---|
| `waiting` | It, or one of its subagents, needs an approval or an answer |
| `working` | A turn, queued message, background command or subagent is running |
| `closed` | Nothing is running and no pane shows it |
| `error` | Its last turn failed |
| `idle` | Ready for a message |

- `send` reopens a closed session. `send` and `start` put the session on screen if no pane shows it.
- Messages look like the user typed them. Files staged in the composer and the editor context are left out.
- `start` uses the first available provider and its defaults unless told otherwise, and refuses `mode: "bypass"`. A `model`,
  `effort` or `mode` the provider does not have is `bad-request`.
- A failure is `{ok:false, error, message}`. `error` is one of `bad-token`, `unsupported-version`, `bad-request`,
  `unknown-session`, `owned-elsewhere`, `unavailable-provider` or `failed`; `message` is for people.
- A connection that closes before the answer means "unknown": the message may have arrived, and requests are not
  deduplicated. A Marcode too old for this protocol closes it every time, without an answer.
- A request in progress keeps the daemon alive. A watcher does not; its connection closes when the daemon exits.

## Daemon or in-process

When the TUI cannot use a daemon it runs the host in-process and its first notice line says
`Running without the background host: <reason>`, for example a newer daemon, a busy older one, a
daemon that is not responding, or a spawn that failed. That notice comes first, ahead of any
`config.json` warning. No such notice means the TUI is attached.
`marcode daemon --status` from the same directory confirms it. `marcode login` always runs
in-process and never starts a daemon.

## Several clients

Each attached client has its own set of shown panes, and the daemon shows the union of them: a
second terminal attaching never hides, discards or digests a session the first one shows, and a
session becomes hidden (stored and recallable in memory) only when no client shows it. When the last client leaves,
the last union stays as it was. The persisted pane layout is shared and last-writer-wins: each
client restores whatever layout was saved last, by any of them.

## Quitting the TUI

Quitting closes the TUI's connection only. Running turns, pending approvals and background tasks
keep going in the daemon; start `marcode` again to pick them up. The daemon keeps its session leases
until it exits, so VS Code shows those sessions read-only ("Running in daemon") for up to
`daemon.idleMinutes` after the last client quits. To stop everything, quit and run
`marcode daemon --stop` (or interrupt the sessions first if it answers `refused: busy`).

## Provider caveat

The daemon's idle check trusts a session's status. Claude reports background tasks after a turn
ends, and Codex reports a subagent thread whose turn is still in flight the same way. OpenCode's
subagents finish inside the turn; this assumes `opencode acp` has no work left once it answers
`end_turn`.

## Troubleshooting

- **The TUI says it is running without the background host.** Read the reason, then
  `daemon.log` in the workspace directory.
- **`not responding`.** The daemon accepted the connection but never answered. Check `daemon.log`;
  if it is truly stuck, kill the pid from `marcode daemon --status`. The next client finds the dead
  pid and starts a fresh daemon.
- **A leftover `daemon.lock` or `daemon.json`.** Harmless once its pid is dead: the next client
  takes over the lock and replaces the record. Delete them by hand only when no `marcode` daemon
  process is running.
- **`startup failed: a daemon is already running`** in `daemon.log`. A second daemon refused to
  start beside a live one; the client attaches to the first.
