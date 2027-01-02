# Marcode

## Scope

A VS Code extension whose secondary-sidebar panel runs several coding-agent sessions at
once, in resizable split panes, with tool approvals handled in the UI and transcripts that
survive a window reload.

In scope:

- A roster of concurrent agent sessions, each its own conversation with its own status,
  model, effort level and permission mode.
- Split panes over the visible subset of that roster, with a persisted layout.
- Tool-permission requests surfaced as cards in the transcript, answered from the UI.
- Durable transcripts: per-session JSONL under `context.storageUri`, paged on demand.
- Two agent backends behind one interface — a scripted `FakeProvider` for tests and
  development, and the Claude Agent SDK for real work.

Out of scope: editing files directly, a terminal, anything that duplicates VS Code's own
chat UI.

Spec: [docs/superpowers/specs/2026-08-13-vscode-agent-manager-design.md](docs/superpowers/specs/2026-08-13-vscode-agent-manager-design.md)
Plan: [docs/superpowers/plans/2026-08-13-vscode-agent-manager.md](docs/superpowers/plans/2026-08-13-vscode-agent-manager.md)

## Architecture

**The extension host owns all state. The webview is a rendering client over `postMessage`.**
That single rule explains most of the code: `retainContextWhenHidden` stays off, the webview
holds nothing durable, and a reload is recovered by replaying host state through `hydrate`.

```
extension.ts
  └─ SessionManager ──── roster, visible set, patch fan-out
       ├─ AgentSession ── one conversation: coalesces deltas, parks approvals
       │    └─ AgentProvider ── FakeProvider | ClaudeProvider
       └─ TranscriptStore ── index.json + per-session JSONL

  MessageRouter ── WebviewToHost → SessionManager calls
  PostBus ──────── fan-out; each registered client supplies its own `wants` predicate

           ┌─────────────────┴─────────────────┐
           ▼ PanelViewProvider                  ▼ ReviewPanel
   WebviewView, all messages           WebviewPanel, its own MessageRouter (answers
                                        what it asked for) + REVIEW_WANTS on the bus
                                        (the manager's unsolicited fan-out only)
           │  postMessage                       │  postMessage
           ▼  (typed, src/protocol/messages.ts) ▼

  webview/vscode-api.ts, reducer.ts,   review/store.tsx, reducer.ts (reduceReview),
  store.tsx, components/ ── panes,     fleet-diff.tsx ── the review surface, its own
  transcript, composer, roster, diff   narrow ReviewState (no byId, no layout, no composer)
```

**The daemon** is the same `createHost` in a detached per-workspace process (`hostKind: 'daemon'`)
with a named pipe / unix socket in front of it. Each connection sends `hello` and gets its own
`MessageRouter` and a `PostBus` registration gated by its `clientKind`; frames are NDJSON
(`src/protocol/daemon-wire.ts`). Client-local work flows back as `act` (one-way) and `req`/`res`
(`pick`, `search`) frames, editor context as pushed `ctx` frames. The TUI and the extension attach
through `src/daemon-client/` (`connectOrSpawn`) and fall back to an in-process host when they cannot.
In the extension every panel holds a `SurfaceLink` from `host/host-connection.ts`, never a manager or
router. See `docs/daemon.md`.

| Path | Responsibility |
|---|---|
| `src/extension.ts` | Thin entry: `activate`/`deactivate` delegate to `host/activate.ts`, which resolves the workspace directory under `~/.marcode`, loads `config.json`, runs the one-time migration, opens the host connection (daemon or in-process), builds the panels over `SurfaceLink`s, and registers the views, commands and tab serializers |
| `src/host/surface-link.ts`, `host-connection.ts`, `in-process-link.ts` | `SurfaceLink`/`HostConnection`; `openHostConnection` decides daemon or in-process once and hands each panel a link (a `DaemonClient`, or a router + bus loopback) |
| `src/host/bind-surface.ts`, `layout-cache.ts`, `await-message.ts` | Wires one webview to a link (queues until the link exists, intercepts client-only messages); the sidebar's last `PaneLayout`; a request/reply helper for commands |
| `src/host/activate.ts`, `commands.ts`, `activation-support.ts`, `memory-reindex-flow.ts` | The body of `activate()`; command registration; legacy-settings seed, storage import and profile warning; the memory reindex dialog logic |
| `src/host/vscode-hooks.ts`, `act-adapter.ts`, `editor-actions.ts` | The VS Code implementation of the editor/picker/search/config/update hooks; adapting them to a `DaemonClient` act/ask; reveal, diff, export, open-external, login terminal |
| `src/host/create-host.ts` | `createHost()`: the store, memory, self-control server, provider and summarizer wiring, with no `vscode` import — what `activate()` and a terminal client both call |
| `src/host/workspace-dir.ts` + `src/shared/workspace-dir.ts` | `marcodeHome` (`MARCODE_HOME` or `~/.marcode`) and `resolveWorkspaceDir`: a workspace to `workspaces/<slug>`, verified by `workspace.json`, numbered on a slug collision |
| `src/host/lease.ts`, `src/host/session-ownership.ts` | Per-session lease files (`sessions/<id>.lock`), one heartbeat timer; a lease is stale after 20s or when its pid is dead on the same machine |
| `src/host/dormant-provider.ts`, `src/host/foreign-tail.ts`, `src/host/roster-sync.ts` | A session owned by another host: an inert provider, a poll that turns the owner's flushed JSONL into patches, and the pure roster merge |
| `src/host/host-config.ts`, `src/host/config-file.ts` | `HostConfig` and its validation; `config.json` load, first-import seed from old VS Code settings, patch-write and reload watch |
| `src/host/migrate-storage.ts` | Copy-only import of the old `storageUri` into the workspace directory; never modifies the source |
| `src/protocol/messages.ts` | Shared wire types. **Types only.** The one module every bundle imports. |
| `src/protocol/daemon-wire.ts` | Daemon frame types (`hello`/`welcome`/`reject`, `msg`, `act`, `req`/`res`, `ctx`, `shutdown`/`bye`/`refuse`). **Types only.** |
| `src/daemon/protocol.ts`, `endpoint.ts`, `daemon-info.ts` | `PROTOCOL_VERSION`, NDJSON encode and capped `LineDecoder`; the pipe/socket path for a workspace dir; `daemon.json` read/write/remove and the token |
| `src/daemon/idle-monitor.ts` | `isBusy` (any session not `idle`/`error`) and the idle-exit timer |
| `src/daemon/client-wants.ts`, `remote-hooks.ts` | `wantsFor(clientKind)`, the bus gating per client; the router's editor, picker, file-search and config hooks proxied to the client as `ctx`/`act`/`req` |
| `src/daemon/connection.ts` | One connection's state machine: hello, version and token checks, ask timeout, slow-client drop (a reply the client asked for never counts against it), `shutdown` (accepted before `hello`) |
| `src/protocol/program-api.ts`, `src/daemon/program-api/` | The protocol for scripts, apart from the UI's: `parse-request.ts`, `program-api.ts` (the verbs, straight on the manager), `lookups.ts` (`models` and `read` rows), `session-view.ts` (`SessionState` → `ProgramSession`), `watch.ts` (roster diffs off the bus), `program-connection.ts` (one connection, answers in order). A connection is a script's when its first line has no `f` |
| `src/host/usage-rows.ts` | Plan usage as percent windows, shared by `marcode__get_usage_limits` and the program API |
| `src/host/open-owned.ts` | Opens a session this host may write to, or says `unknown` / `foreign`; shared by the router and the program API |
| `src/daemon/daemon-server.ts`, `probe-endpoint.ts` | `net.Server` on the endpoint: hello deadline, attached-only client count, roots union, POSIX socket-dir vetting; a POSIX socket path is unlinked only after a probe-connect finds nobody listening |
| `src/daemon/run-daemon.ts`, `dispose-within.ts` | `runDaemon`: refuses beside a live daemon (at startup and again before listening), `createHost` + server, `daemon.json` lifecycle, idle exit; a host dispose that hangs is abandoned after 10s |
| `src/daemon/visible-sets.ts` | Each connection's `set-visible` kept apart; the host shows their union, recomputed when a client leaves and kept when the last one does |
| `src/daemon/login-recipes.ts`, `request-shutdown.ts`, `daemon-main.ts` | Login recipes for `welcome`; the `shutdown` round trip used by `--stop` and upgrades; the JSX-free `marcode daemon …` entry plain Node can load |
| `src/daemon-client/discover.ts`, `spawn-lock.ts`, `version-policy.ts` | `daemon.json` with a live pid; the `O_EXCL` spawn lock with serialized stale takeover; attach, replace or refuse-newer |
| `src/daemon-client/daemon-link.ts`, `daemon-client.ts`, `outbox.ts` | One handshaken socket; `DaemonClient` (a `ClientTransport`) with reconnect, re-`ready` and an outbox for prompts and drafts typed while reconnecting |
| `src/daemon-client/connect-or-spawn.ts`, `spawn-daemon.ts` | Discover, attach, replace or spawn, else a typed fallback reason; the detached spawn recipe for a Bun script or the compiled binary |
| `src/daemon-client/stop-daemon.ts`, `src/host/restart-daemon-flow.ts` | `stopDaemon`: the stop behind `--stop [--force]` and the restart command, which waits for the daemon to exit; the restart command's dialog logic |
| `src/daemon-client/daemon-runtime.ts` | The extension's daemon runs from a copy in `~/.marcode/runtime/<version>-<platform>-<arch>-<hash>`, since VS Code deletes the extension folder on update; copies no live daemon uses are pruned |
| `src/tui/attachment-request.ts` | `request-attachment-path` / `attachment-path` round trip, so a daemon-attached TUI never reads the store itself |
| `src/shared/app-version.ts` | `APP_VERSION`, advertised in `hello`/`welcome` and `daemon.json` |
| `src/providers/types.ts` | `AgentProvider`, `AgentRun`, `AgentEvent`, `ModelInfo`, and the optional `moveThread` and `forkThread` hooks (`forkThread`: native thread fork, `false` falls back to `buildSeed`; `host/native-fork.ts` decides when to ask) |
| `src/providers/claude/session-file.ts` | Claude's per-project session JSONL: the cwd slug, the `projects` root, and the copy that moves a session to a new cwd |
| `src/providers/opencode/move-session.ts` | POST to OpenCode's control-plane move endpoint with a bounded timeout, and the wait for a freshly spawned server to answer |
| `src/providers/fake/fake-provider.ts` | Scripted provider for tests and the walking skeleton |
| `src/providers/claude/` | Claude Agent SDK adapter and `SDKMessage` → `AgentEvent` mapping |
| `src/providers/claude/map-context.ts` | SDK context response → `ContextBreakdown`; structured usage response → `UsageWindow[]` |
| `src/providers/acp/acp-client.ts` | Child stdio → an ACP `ClientSideConnection`; loaded via async `import()` since the SDK is ESM-only and the host bundle is CJS |
| `src/providers/acp/map-updates.ts` | `session/update` → `AgentEvent`; the `ToolMapper` seam is where a vendor plugs in its own tool shapes |
| `src/providers/acp/config-options.ts` | `session/new`'s `configOptions` → `ModelInfo[]` and mode ids |
| `src/providers/acp/permissions.ts` | Permission-option selection off the request's real `optionId`/`kind`, plus `bypass`/`dontAsk` auto-answer policy |
| `src/providers/acp/acp-run.ts` | `AcpRun implements AgentRun` — one ACP session: prompt, cancel, model/mode switches, permission relay; also merges a vendor's auxiliary event source (`childEvents`), answers its out-of-band permission asks (`handleAuxiliaryPermission`) and delegates subagent-spawn detection to `ToolMapper.subagentSpawn` |
| `src/providers/opencode/opencode-provider.ts` | `OpenCodeProvider implements AgentProvider`: spawns `opencode acp`, probes models, `threadScope: 'cwd'` |
| `src/providers/opencode2/map-tools.ts`, `map-modes.ts` | OpenCode's ACP tool calls → this project's canonical `ToolCall` (v1 `task` and v2 `subagent` spawns, `background` flag) and its mode ids — shared by both OpenCode providers; the `ToolMapper` for this vendor |
| `src/providers/opencode2/opencode2-provider.ts` | `OpenCode2Provider implements AgentProvider`: spawns `opencode2 acp`, probes models, `threadScope: 'cwd'`; `moveThread`/`forkThread` (whole thread only) and a hidden run's session delete over the control server; MCP status read on demand over a short-lived control server (throws when it does not start), reconnect by restarting the session (`reconnect: 'restart'`; the ACP session's MCP clients are unreachable, no sign-in route exists); nothing starts a control server at session start; the catalog sweep runs under `probe-lock.ts` and awaits its restore write; the resolved binary is cached until a spawn fails (never a not-found); `OPENCODE2_HOME` expanded per instance |
| `src/providers/opencode2/control-server.ts`, `control-api.ts` | `opencode2 serve --stdio --port 0` with a random basic-auth password: `withControlServer` (one call) and `ControlSession` (lazy, one shared start, restarted once, closed by the background watch whenever no wait or stop is using it); the routes over it — move, fork (`{}` body), delete, interrupt, busy, `/api/mcp` — replies `{ data }`-wrapped |
| `src/providers/opencode2/child-session.ts`, `background-watch.ts` | v2 subagent child sessions nested under their parent's card; the run's `BackgroundWatch` polling a session's busy/idle through the control session |
| `src/providers/opencode2/probe-lock.ts` | The machine-wide catalog-sweep lock (`$XDG_STATE_HOME/opencode/marcode-probe.lock`, `O_EXCL`, stale after 60s or a dead pid): a sweep switches the instance's remembered model, so two at once could restore each other's switch |
| `src/providers/opencode2/binary.ts`, `home-env.ts` | Binary resolution and the v2-vs-v1 version check; `OPENCODE2_HOME` → the four XDG roots |
| `src/providers/opencode2/map-mcp-status.ts` | `/api/mcp` entries (`{ name, status: { status, error? } }`) → `McpServerStatus`; no sign-in, so `canSignIn` is always false |
| `src/providers/opencode/reserve-port.ts` | Binds an OS-assigned loopback port, reads it back, closes — `opencode acp` never prints the port it chose, so one has to be handed to it via `--port`. Inherently racy; the spawn retry in `opencode-provider.ts` is the safety net |
| `src/providers/opencode/subagent-watch.ts` | A second `@opencode-ai/sdk` connection to the same `opencode acp` server, watching for task-tool child sessions ACP itself never forwards; republishes their tool calls and permission asks as nested `AgentEvent`s |
| `src/providers/opencode/map-subagent-tools.ts` | Raw `ToolPart` → the same `AcpToolCall` shape the ACP bridge already produces, so classification stays in `map-tools.ts` alone |
| `src/shared/usage-windows.ts` | Fixed display order for usage windows; shared so neither provider nor host owns the other's table |
| `src/host/mcp/` | `/mcp`: `McpService` (owned by `SessionManager`, routes `mcp-*`/`restart-session`, answers `mcp-panel`; errors are state), `McpChangeLog` (config edits keyed per file, so every session loading that file shows the restart banner), repo-root resolution |
| `src/client-core/mcp/` | Pure `/mcp` logic shared by the webview and the TUI: list rows and summary, command-line splitting (no escapes; Windows paths), README-snippet parsing, spec validation |
| `src/webview/components/mcp/`, `src/tui/ui/mcp/`, `src/tui/view/mcp-keys.ts` | The `/mcp` dialog (list ⇄ add form) in the sidebar and the terminal |
| `src/providers/claude/mcp-status.ts`, `mcp-config.ts` | SDK status → `McpServerStatus` (drops `claudeai` by `source`, never forwards `config`); Claude config edits — `.mcp.json` directly, `~/.claude.json` through Claude's own CLI |
| `src/providers/codex/mcp-control.ts`, `mcp-config.ts` | Codex status (`mcpServerStatus/list` + `config/read` layers) and sign-in; user config via `config/batchWrite`, repo `.codex/config.toml` via `src/shared/toml-mcp.ts` (the app-server refuses project files) |
| `src/providers/opencode/map-mcp-status.ts`, `src/providers/opencode2/mcp-config.ts` | OpenCode `GET /mcp` → statuses over the run's own server; `opencode.json(c)` edits and the instance's global-config rule |
| `src/shared/jsonc-config.ts`, `toml-mcp.ts`, `atomic-file.ts`, `with-timeout.ts` | Comment-preserving JSON member edits (hand-spliced: jsonc-parser's formatter re-flows siblings); `[mcp_servers.<name>]` table-block edits; atomic writes; a cleared-timer race |
| `src/shared/file-cap.ts` | `FILE_CAP`/`MAX_FILE_CAP` — shared so the host and the review webview agree on the default and ceiling without importing across the host/webview boundary |
| `src/shared/project-id.ts`, `src/host/project/project-resolver.ts` | A git remote → project id (`local:<root>` for an `own` override); a cwd → `{ projectId, root }` via `rev-parse --show-toplevel`, `projects.overrides` and `origin`, walking up past a deleted worktree, cached per cwd |
| `src/memory/fts/` | `fts-memory-store.ts` (this workspace's writer), `fts-search.ts` (the shared `MATCH` + folder/project scope), `fts-memory-reader.ts` (a sibling workspace's file, read-only, 250 ms busy timeout) |
| `src/memory/project-memory.ts`, `jsonl-transcript.ts` | `ProjectMemory`: the local store plus every sibling `workspaces/*/memory.sqlite`, searched only for a `projectId` scope; reading a sibling's JSONL for `fetch` |
| `src/sync/` | The sync client, no `vscode`: `crypto.ts` (X25519 sealing, HKDF, AES-256-GCM records whose AAD binds device, record id and key epoch), `pairing-code.ts` (`MRC-`/`MRB-` Crockford codes), `server-url.ts` (https, or http only on loopback/LAN/Tailscale), `credentials.ts` (`~/.marcode/sync/credentials.json`, 0600), `sync-client.ts` (`SyncClient`: enroll, join, pair, revoke with create-only key rotation, `healKeys`, push with random record ids, pull, `follow` over SSE), `api-types.ts` (types only) |
| `src/sync-server/` | `marcode sync-server`: `store.ts` (SQLite: devices by token hash, single-use pairings, sealed keys per epoch, records with server-assigned seqs deduped on record id), `server.ts` (`node:http` API + `sse.ts` event hub), `run.ts` (flags, bootstrap code, signals), `main.ts` (the JSX-free entry esbuild bundles to `dist/sync-server.js`; `Dockerfile.sync-server`); `deploy/sync-server/` (compose with Caddy or Tailscale over the `ghcr.io` image from `.github/workflows/sync-server-image.yml`) |
| `src/host/sync/` | `SyncService`: the host side of the Sync dialog (`sync-*` → `sync-panel`, joined when a request of the same kind is in flight), credentials and `config.json` writes, and the health check behind `sync-status`; `project-rows.ts` lists the window's repos with their memory choice |
| `src/client-core/sync/`, `src/webview/components/sync/`, `src/tui/ui/sync/` | The Sync dialog in both clients over the shared `syncPanel`/`syncStatus`/`syncOpenRequest` state; opened by `/sync` and `marcode.sync.open` |
| `src/sync/memory-records.ts`, `sync-state.ts` | Memory payloads (`memory`, `memory-withdraw`) with their size caps; the machine-wide outbox, published-digest keys and per-device cursors |
| `src/memory/remote-memory.ts` | Other devices' memory as an FTS store recalled only by project; one writer (the engine's host), read-only elsewhere |
| `src/host/sync/memory-publisher.ts`, `sync-engine.ts` | The `MemoryStore` wrapper that queues a session's memory on index and a withdraw on forget; the lease-elected engine that pushes the outbox (size-bounded batches, a refused record dropped alone) and pulls every other stream from its cursor |
| `src/sync/session-records.ts`, `payload-size.ts` | Session payloads (`session-meta`, `session-ops` with a per-session `rev`, `session-delete`), each under the 512 KB cap; `PublishedState` is `SessionState` minus host-only fields |
| `src/host/sync/session-publisher.ts`, `src/host/project/git-branch.ts` | Sends this host's synced sessions to the outbox: everything on a session's first write after pairing, then each `TranscriptStore` write that reached disk, metadata when it changed (after each `persist()`), a tombstone on delete |
| `src/host/sync/session-mirror.ts`, `remote-roster.ts`, `remote-sessions.ts` | The engine's machine-wide mirror of other devices' sessions (`sync/mirror/<device>/`, a `TranscriptStore` root each, idempotent upserts, gap detection by `rev`); its reader; the rows the manager merges for the window's projects and the read-only tail over them |
| `src/sync/owner-key.ts`, `move-records.ts` | The opaque per-session owner key (HMAC under the oldest sync key); `move-request`/`move-reply`/`thread-chunk`/`attachment` payloads, `chunkFile` and `assemble` |
| `src/host/sync/thread-publisher.ts`, `thread-paths.ts`, `materialize.ts` | A native thread uploaded at every turn end (incremental, a new generation when the file shrank); cross-OS path rewrite of a moved thread; a mirrored session rebuilt under the target checkout (thread imported, else `buildSeed`) |
| `src/host/sync/move-responder.ts`, `move-service.ts`, `checkouts.ts`, `wire-moves.ts`, `src/host/project/checkout-state.ts` | The source answering a move (refusals, finish or cancel the turn, yield, reply with `lastRev` and the code); the target's move here, take over and move panel; checkout choice and `git fetch` + `createWorktree`; the wiring in `createHost`; the "all pushed" check |
| `src/host/code/` | Unfinished code between machines, git only: `carry-check.ts` (what cannot travel, what would), `snapshot.ts` (unpushed commits and the changed files as one bundle, through a throwaway index), `land.ts` (that bundle as a new worktree with the changes uncommitted, and its undo), `land-in-place.ts` (the same into the checkout a session left, and its undo), `unpack.ts`, `kept.ts` (hidden refs of what an updated checkout held), `run-git.ts` |
| `src/host/sync/arrivals.ts`, `move-holds.ts`, `claim.ts`, `src/sync/move-journal.ts` | Both ends of a move across a crash: the target's journalled stages up to the claim and the prompt; the source's yielded session until somebody's claim settles it; the claim that can tell "lost" from "no answer"; the journal rows |
| `src/host/sync/handoff-service.ts`, `src/host/machines/` | Handing a session over: the offer, its progress and failures, the dialog's panel; `MachineSource`, the places a session can go (`PairedDevices` today) with why each cannot take it |
| `src/host/sync/return-target.ts`, `checkout-locks.ts` | Move back: the checkout a session was handed off from, its repository, and why its code cannot go back into it (changed since, or another session of any workspace at work there); `checkout-locks.ts` lets one session at a time update a checkout |
| `src/host/sync/handed-off.ts`, `src/machine/handed-here.ts` | Sessions handed away (a remote row that keeps its pane and gets the finished mark) and received (no pane, not "hidden" either); how many received ones still run, which keeps the listener alive |
| `src/sync/blobs.ts` | Encrypted files in 1 MB chunks on the sync server, 50 MB at most, gone after 7 days or once landed |
| `src/client-core/sync/handoff-dialog.ts`, `src/webview/components/handoff/`, `src/tui/ui/handoff-dialog.tsx`, `handoff-lines.tsx` | Every word of the handoff dialog, strip and notice, and their two renderings; opened from the pane menu (`pane-menu.tsx`) and `m` in the TUI roster |
| `src/sync/live-client.ts`, `src/sync-server/live-hub.ts`, `src/host/sync/live-text.ts` | An answer on another device while it is written: `live-sender.ts` (the owner: additions every 250 ms while somebody watches, else a look every 2 s), `live-views.ts` and `live-view.ts` (the watcher: what is being written laid over the mirrored transcript). The server passes it on and keeps nothing; one without it costs nothing but the delay |
| `src/sync/command-records.ts`, `src/host/sync/command-inbox.ts`, `command-sender.ts`, `command-executor.ts`, `remote-route.ts` | Commands to another device's session: the `command` / `command-reply` payloads; the engine's files for them in the mirror; the sending side (straight to the server, never the outbox; kept as `SessionState.outgoing` until answered); the running side (one executor per session owner, claimed in `SyncState` before it runs); which client messages become commands and which waiting requests a mirrored transcript still has |
| `src/client-core/remote-session.ts`, `src/webview/components/outgoing-commands.tsx`, `src/tui/ui/outgoing-lines.tsx` | What a client may do with another device's session (refused text, Stop, labels) and the unconfirmed commands with Retry and Discard |
| `src/client-core/sync/move-dialog.ts`, `src/webview/components/move-dialog.tsx`, `src/tui/ui/move-dialog.tsx` | The move dialog's slice (`reduceMove`) and every word of it (`moveDialogView`, `moveMessage`), and its two renderings: "Move here…" on a remote History row, "Move back" on a handed-off pane (`handoff/move-back-dialog.tsx`), `m` in the TUI roster |
| `src/machine/` | The listener behind "accept work": `listener.ts` (one per machine by `~/.marcode/machine/listener.lock`; runs the sync engine and `MachinePublisher`, wakes workspaces), `wake.ts` (`WakeFinder`: a move request nobody live can answer), `idle-stop.ts` (a sandbox turning itself off), `serve.ts` (the process: log, login shell environment, restart after an update), `login-item.ts` (launchd, systemd user unit, Windows Run key), `program-record.ts` (`program.json`, how the extension finds the terminal program) |
| `src/sync/machine-records.ts`, `src/host/sync/machine-publisher.ts`, `machine-control.ts`, `open-sync.ts` | What a device says about itself (accepts work, providers, projects), sent only when it changed; the host turning the listener on by running `marcode machine enable`; opening the machine-wide sync stores |
| `src/tui/machine-commands.ts` | `marcode machine` status, enable, disable, serve |
| `src/sandbox/` | Machines Marcode makes: `types.ts` (`SandboxProvider`, seven operations), `config.ts` (`sandboxes` in `config.json`), `providers.ts` (type → class), `boat/` (Boat over its HTTP API), `command/` (a program of the user's: one call per operation, JSON in and out, versioned rules in `docs/sandboxes.md`; `examples/docker-sandbox` is one), `records.ts` (one file per machine, written before it is made), `secrets.ts` (keys, 0600), `sandboxes.ts` (create, list, find, stop, delete), `check-provider.ts` (the rules, run against a real machine) |
| `src/sandbox/scripts.ts` | The shell scripts that prepare a bare machine: check logins, install the program, clone, and the keeper loop around `marcode machine serve`. All of them can run twice |
| `src/sandbox/tailscale/` | A sandbox on the user's Tailscale network, for a sync server that is only there: `settings.ts` (the OAuth client, 0600), `tailscale-api.ts` (one-time tagged keys, removing a device), `scripts.ts` (install, join, probe), `tailnet.ts` (joining, the check that it cannot reach this computer, leaving) |
| `src/host/sync/outgoing-file.ts` | Messages to other devices nobody confirmed, kept in the workspace's `outgoing.json` over a restart and shown again as not sent or unsure; never sent again by themselves |
| `src/host/sandbox/` | Sandboxes as machines to hand a session to: `sandbox-machines.ts` (`SandboxMachines implements MachineSource`: refusals, making one), `sandbox-keeper.ts` (who has which, and deleting what nobody needs, also after a crash), `host-beats.ts` (which Marcode processes are alive, so that only a dead one's work is taken over), `waker.ts` (starts one that turned itself off, also another computer's with the same account), `care.ts` (what the user sees and does: when its provider may delete one, that it is gone, stop, keep longer, delete, the Sync dialog's list), `set-up.ts` and `boot.ts` (the steps), `inside.ts` (what the Marcode in it answers: `marcode sandbox inside join|prepare|ready|leftovers`, JSON each way), `leftovers.ts` and `other-repos.ts` (work that exists only there, in any repository on the machine), `retire-device.ts` (its sync access) |
| `src/client-core/sync/sandbox-view.ts`, `src/webview/components/sync/sync-sandbox-list.tsx`, `src/webview/components/handoff/delete-sandbox-dialog.tsx` | Every word about a sandbox in the pane and in the Sync dialog, for both clients, and the two webview pieces of it |
| `src/tui/sandbox-commands.ts` | `marcode sandbox` add, test, secret, list, start, stop, delete, and the hidden `inside` |
| `src/tui/sync-commands.ts` | `marcode sync` setup, join, pair, devices, revoke, status, leave |
| `src/tui/self-update/` | The released `marcode` updating itself: `release.ts` (latest version, checksum, download), `swap.ts` (rename over the executable, aside first on Windows), `update-state.ts` (`~/.marcode/update.json` and the updater lock), `self-update.ts` (the whole update, never rejects), `background.ts` (when to check; `marcode update`). `MARCODE_RELEASE_URL` is baked in by `publish.yml` only |
| `src/host/extension-version.ts` | `~/.marcode/extension.json`: the extension's version, written at activation; the self-updater never moves past it |
| `src/providers/claude/cli-path.ts` | Which Claude CLI runs: the configured one, the SDK's bundled one, else the installed one (the standalone program bundles none) |
| `src/memory/sqlite-driver.ts` | `openDatabase`: `bun:sqlite` under Bun, `node:sqlite` otherwise, behind the narrow `SqlDb` the FTS store uses; finalizes each statement after one use (Bun's `close()` otherwise leaves the file locked) and probes FTS5 at open |
| `src/host/transcript-store.ts` | `index.json` + per-session JSONL under the workspace directory; append, load, page. Index writes are atomic; a foreign session's writes are refused |
| `src/host/account-cache/` | `account-cache.ts`: machine-wide `~/.marcode/account.sqlite` (plan usage and model catalog rows, newest `fetchedAt` wins); `validate.ts`: shape checks on stored rows; `seed-from-workspaces.ts`: one-time import of per-workspace `usage.json`/`catalog.json` |
| `src/host/agent-session.ts` | One conversation: transcript, status, pending approvals |
| `src/host/session-manager.ts` | Roster; create/close/delete; patch fan-out to the visible set |
| `src/host/shell/shell-aliases.ts`, `shell-runner.ts` | `shell.aliases` validation and `!` line resolution; the pure-Node spawn with output cap, timeout, cancel and tree kill, and Git Bash discovery on Windows |
| `src/host/shell/shell-controller.ts` | One session's current `!` run, owned by `AgentSession`; the output is transcript-only and never reaches the model |
| `src/client-core/shell-command.ts`, `shell-card.ts`, `shell-as-tool.ts`, `running-shell.ts` | `parseShellCommand` (a leading `!`); the adapter that renders a shell item as a "You ran" tool card in both the webview and the TUI; the running command the pinned cancel bar targets |
| `src/host/self-control-mcp-server.ts` | One loopback HTTP MCP server exposing `marcode__spawn_session` to every session's provider; started at `activate()`, token/url threaded into all three provider constructors |
| `src/host/self-control/` | The self-control tools' parts: `spawn-support.ts` (`resolveSpawn` shared by `spawn_session` and `spawn_collaborators`), `worker-preamble.ts` (what a collaborator is told), `register-collaborators.ts`, `register-context-usage.ts`, `register-usage-limits.ts` (`marcode__get_usage_limits`: refresh, then `usageSnapshot()` as percent windows), `register-modes.ts` (`marcode__list_modes`: per-provider mode ids, labels and the default), `register-handoff.ts` (`marcode__handoff`: summarize, spawn a child of the caller seeded with the digest, then close the caller) |
| `src/host/subagent/` | Hosted nested sessions (`nested: true` on `marcode__spawn_session` and `marcode__spawn_collaborators`; `marcode__await_subagent` collects a reply; `self-control/family.ts` lets a nested child, its siblings and its parent message each other): `SubagentService` (owned by `SessionManager`; background-only runs whose reply is delivered to the parent as a message, `awaitResult`, subtree cancel, counts, detach for promote), `SubagentBridge` (taps a child `AgentSession` and re-ingests its events into the parent as one nested `subagent` card, with mirrored request ids from `mirror-ids.ts`), `host-approval.ts` (`gateSpawn`: an explicit `mode: "bypass"` spawn is a host-originated permission card on the caller); `SubagentService.prepare`/`start` split creation from running so a team can learn each other's names first |
| `src/host/message-router.ts` | `WebviewToHost` → manager calls. No `vscode` import, so it unit-tests. |
| `src/host/tool-images.ts`, `src/shared/tool-image.ts` | Every transcript message to a client (router `emit` and `PostBus`) carries a `ToolImageRef` in place of each base64 image, whether a `json` block or a generated `image` output, nested children included; `request-tool-image` reads the bytes back by session, item and position. Copies, never the store's items |
| `src/host/transcript-images.ts` | Tool images as files: a result's images are saved to `images/<session>/<sha256>.<ext>` before the item is held, persisted or posted, and an `image-file` block points at them. A transcript from an older build is converted on its next write. Forks copy the files, `remove` deletes them, a move carries the newest 32 MB, and sync puts each image that fits a record back inline once |
| `src/client-core/tool-image-request.ts`, `src/webview/components/tool-image.tsx` | The `request-tool-image` / `tool-image` round trip, and the image view with its loading and retry states; the TUI prints `[image]` |
| `src/host/panel-view-provider.ts` | `WebviewViewProvider`; HTML + nonce; transport |
| `src/host/webview-html.ts` | One CSP and nonce for every webview surface |
| `src/host/post-bus.ts` | Fan-out to registered clients; `REVIEW_WANTS` is the review tab's allow-list |
| `src/host/review-panel.ts` | The review editor tab: creation, restore, transport |
| `src/host/history-panel.ts` | The session history editor tab: creation, restore, transport. Its bus allow-list (`HISTORY_WANTS`) is `sessions-changed` only — every column it shows is already on `SessionState` |
| `src/host/focus-session.ts` | Adds a session to the split (`focus-session` in the router); the fleet and history tabs reveal the sidebar themselves |
| `src/memory/session-digest.ts` | Thin wrapper: `digestSession(items)` = the extractive `indexLine`, kept for the memory-off history path |
| `src/memory/digest.ts` | `SessionDigest`, the extractive digest, `indexLine` (the one-line pointer), `digestText` |
| `src/host/digest/digest-service.ts` | The only writer of a digest: serial queue, close-time refresh, reindex with resume |
| `src/host/digest/llm-summarizer.ts` | Hidden, tool-less `AgentRun` (started `withoutSelfControl`) that writes an LLM digest |
| `src/host/digest/llm-prompt.ts` | Trimmed summary prompt and the tolerant JSON reply parser |
| `src/shared/memory-settings.ts` | `marcode.memory.enabled` and `marcode.memory.summarizer` ids and validation |
| `src/shared/path-scope.ts` | `isWithin(root, path)`: separator- and case-aware folder containment for recall scoping |
| `src/shared/theme-settings.ts`, `theme-css.ts` | The `theme` key vocabulary and hex validation; the webview mapping to `:root` CSS variables, injected by `webview-html.ts` under the style nonce. The TUI side is `deriveTokens`' overrides |
| `src/history/` | The history client: its own narrow reducer, store and surface (toolbar, table, rows) |
| `src/history/history-rows.ts` | Pure filter/sort/group of the roster into pinned and rest |
| `src/host/fleet-diff.ts` | One tree's change set: base resolution, numstat + untracked parsing |
| `src/host/claim-paths.ts` | Provider edit paths → git's repo-relative POSIX spelling |
| `src/host/diff-content-provider.ts` | `mar-diff:` scheme — a file's content at the base ref, via `git show` |
| `src/webview/` | Transport, reducer, store, components |
| `src/webview/lib/client-store.ts`, `src/webview/store.tsx` | The webview's external store: streamed deltas are batched per session (`DELTA_FLUSH_MS`), and `useStore()` exposes state without transcripts, so a chunk re-renders only what follows it through `usePane` |
| `src/webview/lib/use-render-window.ts` | How many transcript entries are mounted; the pane keeps every item, "Load earlier" reveals local rows before asking the host |
| `src/webview/lib/use-stick-to-end.ts` | Follows streamed content within the frame that grew it; the vendored scroller does so one frame late |
| `scripts/ui-harness/stream-bench.mjs` | Keystroke delay in headless Chrome while several sessions stream; run it before and after touching the store or the transcript |
| `src/webview/components/context-ring.tsx` | Context-fill ring + breakdown popover, mounted in the composer |
| `src/webview/components/usage-strip.tsx` | Panel-level account usage windows |
| `src/webview/components/tool-render.ts` | `(name, input, output)` → one-line header + typed blocks. Pure; no React. |
| `src/webview/components/tool-body.tsx` | Renders those blocks — command, diff, path, todos, clamped output |
| `src/review/` | The review client: its own reducer, store and surface |
| `src/review/fleet-diff.tsx` | The fleet diff surface: trees, session groups, file rows |
| `src/review/fleet-diff-groups.ts` | Pure grouping of a flat `TreeDiff` into session groups |
| `src/client-core/` | Pure client state shared by the webviews and the TUI: reducer, `ClientTransport` and its loopback, drafts, history, tool-card formatting. No React, DOM or `vscode` |
| `src/tui/` | The terminal client's non-UI half: boot, cli, keymap, view models, subcommands, shutdown |
| `src/tui/ui/` | OpenTUI components, store, `App` and `main.tsx` (the Bun entry point) |
| `src/tui/ui/transcript/` | `collapsible.tsx`, `tool-card.tsx`, `subagent-card.tsx`, `tool-blocks.tsx`: webview-parity cards built on `client-core/tool-render` and `client-core/subagent-window` |
| `src/tui/ui/use-ticker.ts` | The one shared animation interval (spinners, subagent elapsed time); runs only while something subscribed is active |
| `src/tui/ui/termcn/` | termcn components installed by the shadcn CLI, patched only as its `PATCHES.md` lists; `src/tui/ui/tui-theme.tsx` maps our terminal colours into its theme |
| `src/tui/ui/tokens/` | `deriveTokens` (terminal palette to RGB surfaces, diff and syntax tints), `TokensProvider`, `detectTokens`; consumers fall back to named colors when tokens are `undefined` |
| `src/tui/ui/transcript/collapsible.tsx`, `row-label.tsx`, `diff-block.tsx`, `diff-view.ts` | Flat card rows (no frame; selection is the transcript's gutter bar) and their shared label column; native `<diff>` with width-chosen split/unified; hunk validation before a patch reaches the renderer |

**Build:** esbuild produces six bundles — `dist/extension.js` (node/CJS, the host), `dist/daemon.js` (node/CJS, the detached daemon the extension spawns) and four
browser/IIFE webview bundles, one per surface: `dist/webview.js`/`.css` for the sidebar,
`dist/review.js`/`.css` for the review tab, `dist/fleet.js`/`.css` for the fleet tab and
`dist/history.js`/`.css` for the history tab. TypeScript, React 19, Tailwind v4.

The TUI is a Bun/ESM build, not an esbuild bundle and not part of the extension: `yarn build:tui`
(`dist/tui/tui.js`) and `yarn build:tui:bin` (standalone `bin/marcode[.exe]`). See `docs/tui.md`.

**Tests:** mocha for unit tests (`yarn test:unit`, TDD-style `suite`/`test` globals, run
straight from source through the `tsx/cjs` hook), mocha + jsdom for webview DOM tests
(`yarn test:dom`, components mounted under a real `StoreProvider` and driven with genuine
`HostToWebview` messages — see `src/test/dom/harness.tsx`), `@vscode/test-cli` for
integration (`yarn test`).

`yarn test:tui` runs `bun test src/test/tui` behind the RAM guard; pure TUI logic stays on mocha in
`src/test/unit/tui-*.test.ts`. TUI tests never hand a renderer or renderable to an assertion
(`scripts/check-tui-asserts.mjs`).

### Invariants

These are not style preferences. Breaking one breaks the design.

- **`src/protocol/messages.ts` is types-only.** No runtime code, no `vscode` import. So is
  `src/protocol/daemon-wire.ts`.
- **Nothing under `src/tui/` or `src/client-core/` imports `vscode`; `src/client-core/` has no React or DOM.**
- **The daemon is `createHost` plus a transport; nothing under `src/daemon/` or `src/daemon-client/`
  imports `vscode`.**
- **Scripts use the program API, never the UI protocol.** It has no panes, layout or snapshots, and its shapes are its
  own: never put a `SessionState`, `TranscriptItem` or `ProviderInfo` on it. Every request gets an answer or a coded
  error, and none hydrates or probes models; only `usage` asks a provider anything. It has its own version, and
  `PROTOCOL_VERSION` does not cover it.
- **A client never touches a session's JSONL or the manager directly when a daemon is attached.**
  Everything goes over the socket as messages, including what used to be a direct call (the
  attachment path is the `request-attachment-path` / `attachment-path` pair).
- **Extension panels hold a `SurfaceLink`, never a `SessionManager`, `PostBus` or `MessageRouter`.** A window's mode
  (daemon or in-process) is decided once, by the sidebar's connect; later surfaces never re-decide it. With a daemon
  attached, `deactivate()` closes sockets and never disposes a host.
- **A client never replaces a daemon it cannot prove is gone or older and idle.** A newer-protocol
  daemon is left alone (fallback), a busy older one too, and a handshake timeout never marks
  `daemon.json` stale; only a refused connect does. A daemon marked `stoppingAt` is
  waited for, never replaced. The one exception is the user asking: `--stop --force` or the restart command.
- **Nothing under `src/providers/` or `src/protocol/` imports `vscode`.** Neither does
  `src/host/message-router.ts`. This is what keeps them unit-testable outside the
  extension host.
- **Every protocol message addressed to a session carries an explicit `SessionId`.** There
  is no implicit "current session" on the wire.
- **Errors are state, never exceptions.** A failing provider puts a session into `error`
  with a transcript item. Nothing rejects across `postMessage`, and no handler leaves an
  unhandled rejection.
- **Transcript patches fan out only to visible sessions.** `sessions-changed` and
  `session-status` are ungated. A hosted subagent (`SessionState.kind === 'subagent'`) is never visible and never in
  `summaries()`; its events reach clients only through the parent, which ingests them (`AgentSession.ingestNested`)
  under one card, so approvals are answered on the parent with namespaced request ids.
- **A side chat (`SessionState.kind === 'side'`) is hidden like a subagent but is its own pane.** It is a
  fork of `parentId` inheriting its permission mode (including `bypass`), absent from `summaries()`, history, recall
  and the digest; a pane showing one is kept current by `side-summary`, never by `sessions-changed`. Its pane is not
  restored after a reload, an unused one (`hasOwnTurns`) is deleted on close or reload, and deleting the parent deletes it.
  It cannot call `marcode__spawn_session`, `spawn_collaborators`, `send_message` or `handoff` (`SIDE_CHAT_REFUSAL`).
  Promote drops `kind` and keeps `parentId` and `origin`. `merge-side-chat` queues a digest as the parent's next-send seed, even while the parent is working;
  it is not the git `bring-back` flow. Every fork and side chat records `parentId` + `origin`, and the parent's
  `children` list is derived from them.
- **The sync server never sees plaintext, keys or pairing secrets.** It stores token hashes, public keys, sealed key
  blobs and ciphertext. Records are pushed with random record ids and get their seq from the server (several hosts
  share one device's credentials); key epochs are create-only. A client seals keys only to device rows carrying a
  valid admission tag (an HMAC by a key holder) and accepts a new epoch only when it is tagged with the previous
  epoch's key, so the server can relay devices and epochs but never invent one. Sealed blobs are bound to their epoch
  and recipient. A **restricted device** (a pairing made with `onlySession`) is held to one session by the server: it cannot pair,
  revoke others or touch keys, claims only that session and not again once it gave it away, and deletes only its own blobs. Only
  clients that send `x-marcode-sync: 2` ever see one or its records. Nothing under `src/sync/` or `src/sync-server/` imports
  `vscode`, and the client never imports the server.
- **The webview loads no remote resources.** No CDN scripts, styles, fonts or images.
- **CSP:** `default-src 'none'`; scripts and styles restricted to `webview.cspSource` plus
  a per-load CSPRNG nonce; `localResourceRoots` pinned to `dist/`.
- **Filenames are kebab-case**, including React components (`session-list.tsx`, not
  `SessionList.tsx`). Component *identifiers* stay PascalCase.
- **DOM tests drive components through the real `StoreProvider`.** State arrives as genuine
  `HostToWebview` messages via `sendFromHost`; assertions read the messages the webview
  posted back. Never mock `useStore` or hand-build a `ClientState` — a fake provider bypasses
  `reduce` and lets a test pass against a state the host could never produce.
- **Never pass a DOM node to an assertion.** Compare a boolean, a string, or a count —
  `assert.strictEqual(container.querySelector('div') === null, true)`, never
  `assert.strictEqual(container.querySelector('div'), null)`. A failing `assert` builds its
  message with `util.inspect` on the actual value, and a jsdom element reaches its parents,
  its `ownerDocument` and that document's `window`, so inspecting one div walks the entire
  graph. This is not a slow leak: the node-valued form allocated **3.5GB in 4 seconds** and
  took a developer machine down on 2026-08-14. It only detonates while the test is red,
  which is exactly when you are running it. `screen.getByX` helpers are safe — they throw
  their own message and never hand the node to `assert`.
- **Live text is for the eye only.** It is never stored, indexed or handed to an agent, on the server or here. The mirrored transcript has
  the last word; what is being written only stands in for an older version of the same answer. It is accepted from the device the row
  names and nobody else, and a host sends it only for sessions it also publishes.
- **Another device's session is a remote row (`SessionState.remote`), written only by its owner; others may send it commands.** It is
  foreign: never written to `index.json`, never leased, digested, indexed, withdrawn or published from here, never
  busy for the daemon's idle exit, never a review tree, never forked, and invisible to the self-control tools. It
  opens over a dormant run (an inert provider when this host lacks it) and a `ForeignTail` on the machine-wide
  mirror, which only the sync engine's lease holder writes; the cursor never passes ops the mirror has not
  flushed, and a session op that fails to apply is retried rather than skipped. The history tab and the TUI roster
  list remote rows per device; the server reports presence (an open event stream), and an offline device's rows
  read idle.
- **Between devices, ownership is the server's owner record, changed only by compare-and-swap.** No record means the
  publishing device owns the session at epoch 0. A move is asked by the target and answered by the source, which yields
  (read-only, flushed) before replying with its `lastRev`; the target claims only once its mirror holds that rev. Each step is journalled in `SyncState` before it is taken, so a
  restart ends with one owner: before the claim every failure undoes the landing and leaves the source usable; after an ok
  reply the source takes the session back only by winning a claim of its own. One whose new owner went away before its copy
  arrived is taken back only when the user asks (`MoveHolds.takeBackNow`), by a claim against that owner's record. The prompt of a handoff runs only after the
  claim, at most once. A host
  that sees another device's record for a session it holds gives it up: anything it never published past the record's
  `baseRev` becomes a fork, its outbox for that session is dropped, and the local row goes.
- **Unfinished code travels as a git bundle through the sync server, and nothing is ever pushed to origin.** `git fetch origin`
  (all of it, or one branch) is the only network git command Marcode runs, on both sides of a move. Taking a snapshot leaves
  the source's HEAD, index, refs and files byte-identical, and landing makes a new worktree, never touching one. The one
  exception is a session moved back to the checkout it was handed off from (`land-in-place.ts`): only while its branch, commit and
  files are what was handed off, no other session works there and the returned commit builds on it. What it held is kept under
  `refs/marcode/kept/` for 14 days, a file git does not track is never overwritten, and undoing it never deletes a folder
  (`undoLanding` is for new worktrees only).
- **A restricted device gets nothing from another device it was not offered.** Its commands are refused, a session is handed to it
  only for an open offer, an answer counts only from the device that was asked, and its copy of a session never stands in for
  another device's unless the owner record names it. A sender not in the device list yet waits; it is never taken for trusted. Its
  memory records are skipped, its messages are filed apart (`inbox-sandbox/`), and a session coming from one never lands in bypass.
- **Every id in a synced record is hostile until `isSafeId` passed it** (`src/sync/safe-id.ts`): ids become file names here. One
  device's broken stream or mirror never holds up another's, and a pull that got no answer is tried again by itself.
- **A command from another device runs at most once.** Its id is claimed on disk before it runs; one found claimed but
  unanswered after a restart is answered "may have run", never run again. One older than ten minutes (by the server's clock) is
  answered, not run. A command goes straight to the server: what cannot be sent now is shown as not sent, never queued for
  later, and only a failure where no connection was made may be called "not sent". With `sync.acceptWork` off a machine runs no
  command but Stop, and only `sync.allowBypass` lets another device switch a session to bypass or approve a bypass spawn.
  `waitingOn` and `queued` are published for this; a move drops both, so an old owner's queue never replays.
- **A sandbox provider only makes machines.** It knows nothing about sessions, sync, git or agents, and every rule it must keep is
  checked by `check-provider.ts` and written in `docs/sandboxes.md`. A machine is written down before it is made and forgotten
  only after the provider deleted it; "not allowed to see it" is never read as "gone".
- **A sandbox on the user's Tailscale network gets no further than the sync server.** It joins before Marcode puts anything in it, and
  is refused when it gets through to a port this computer opened for the check, or when this computer does not answer a ping there, since
  then a closed port proves nothing. The OAuth client never leaves this computer; only a key
  for one device does, over stdin. `tailnet` is written on the record before the key is made, and its device is removed after the
  machine is deleted, tried again until it worked.
- **A sandbox that may hold a session is never deleted by itself.** Its record says how far it got (`setup`, `offered`, `given`, `done`).
  `setup` and `offered` are cleaned up by whoever finds the session still here; `given` is deleted only by the user, or after a
  Move back that found nothing left in it, and when that cannot be told it is stopped and kept. A record becomes `offered` before
  its session stops counting as being worked on. A Move back writes `returned` on the record before its arrival leaves the journal, so a
  crash in between still ends in that check; a take over never does. Every login goes in over stdin, never on a command line, and the machine's
  sync device is revoked after it is deleted, tried again until it worked.
- **A sandbox decides itself when to stop, and only a user's action starts it.** It stops when no workspace has a host, nobody waits
  for it and its outbox is empty; it says so first (`machine-info.stopped`), then looks once more, so a message is either seen by it
  or sent by someone who sees that it is stopped. Without the sync server it stays on for three hours at most. One that fails to
  stop itself goes on saying that it is stopped, wakes nothing, and is stopped by a computer that can (`SandboxWaker.stopStuck`). `reach: 'stopped'` is a sandbox this computer can start (`SandboxWaker.has`), and
  starting it always runs the boot script, which marks it as wanted (`woken`). A command waits for that before it goes to the server,
  in typed order; Stop never starts one. Which sandboxes exist is published by the computer that made them (`machine-info.sandboxes`) and never read from a sandbox. Another
  computer may delete one; only the provider's own `gone` makes its maker forget it, never the sync server's word. What is done to one
  by the user runs under `SandboxWaker.hold`, so that nothing starts it at the same time.
- **The listener is not a host.** It opens no workspace store and answers no request: it wakes the workspace's daemon, which
  does. Its locks use the lease host `daemon`, since an older build reads an unknown value as "no lease" and steals it. It
  runs the sync engine with `RemoteMemory` whenever memory is on, because an engine without one skips memory records for good.
  Only the `marcode` program installs or removes the login item. Turning accept-work off stops it at once, except while a session
  handed to this machine still runs.
- **A host never writes a session it does not own.** The lease file is the owner. A session leased
  by another live host is opened over a dormant provider and `TranscriptStore.markForeign` turns
  every append, replace, flush and remove for it into a no-op, so even a mutator that slips past the
  UI cannot touch the owner's JSONL. Deleting a foreign session is refused. Never infer "deleted
  elsewhere" from a missing index row that this host has not itself seen on disk.
- **`config.json` is the single source of truth for host settings.** Every setting the host consumes
  (`enabledProviders`, `providerInstances`, `systemPrompts`, `claudePath`, `codex.path`, `opencode.path`,
  `usageMirrors`, `memory.*`, `projects.*`, `sync.*`, `sandboxes`, `review.*`, `favoriteModels`, `theme`, `claude.claudeAiConnectors`, and the terminal-only `update.auto`) lives in `~/.marcode/config.json`, read by
  `createHost`, the account-setup wizard and the favorites handler alike. Only pure-UI settings stay in
  VS Code (`marcode.debug`, `marcode.showCacheTimer`, `marcode.agentsMdNudge.excludePaths`). A change
  takes a window reload. See `docs/config.md`.
- **Which providers exist is a setting; whether they work is a probe.**
  `enabledProviders` in `config.json` (default `["claude","codex","opencode2"]`) decides what
  `activate()` registers, and a provider left out is not constructed at all — it
  appears in neither `catalog()` nor `unavailable()`, because "nobody asked for this
  backend" is not a diagnosis of it. `fake` is a legal value, never a default: a
  shipped panel offering it would offer a backend that answers "ok" to everything.
  Emptying the setting is how the no-provider empty state is reached on purpose.
  Registration happens once, at activate, so a change prompts a window reload rather
  than pretending to apply live.
- **An empty catalog is two different claims, and `probing` is which one.** Nobody
  has answered yet, or nothing here can run an agent — one second apart, and only
  the second is a diagnosis. `hydrate` answers it from `SessionManager.willProbe()`,
  `refreshModels` closes it with `probing: false` *even when it asked nobody*, and
  the webview reads an absent field as "still probing". The empty state waits while
  probing, lists per-provider reasons once settled, and — with nothing enabled, so
  nothing to re-ask — offers the setting instead of a retry.
- **A provider's model list is its availability.** Models come from the backend,
  so an empty list means the backend never answered — there is no hardcoded fallback
  catalog, because listing a model is also a claim that this install can run it.
  `SessionManager.catalog()` carries only providers with models, `create()` refuses the
  rest, and `unavailable()` carries them with the reason their last probe gave.
  Re-probing (`refreshModels`) is the whole mechanism for re-checking an install.
  The one permitted stand-in is `SessionManager.seededModels`, restored from
  the shared `~/.marcode/account.sqlite` `catalog` table (seeded across workspaces): the list
  a provider's **last successful probe** returned, consulted only
  while its own `listModels()` is still empty. It exists because hydrate ships whatever
  `catalog()` says at `ready`, and without it every restored pane spends the first second
  read-only with a dead model switcher. It is a stand-in for an answer, never a substitute
  for one — `refreshModels` deletes it the moment the probe replies, success or failure, so
  it cannot survive one real answer. A **failure** is still never persisted: a restored
  reason would describe an install nobody checked this launch.
- **Usage and context surfaces read in percentages.** Every *share* — the ring, the
  slices, the usage windows, each memory file — is a percentage, and a token count may
  never stand in for one. The single exception is the context dialog's window line
  (`usedTokens` / `windowTokens` on `ContextBreakdown`): a percentage cannot say which
  window it is a percentage of, and 17% of 258k and 17% of 1M are the same reading of very
  different sessions. It is quoted once, as the bar's caption, and providers report both
  fields or neither. `ContextBreakdown.raw` carries the provider's unmapped numbers for `marcode__get_context_usage` only; no client renders it. Everywhere else tokens stay inside the mappers
  (`src/providers/claude/map-context.ts`, `src/providers/codex/map-usage.ts`).
- **Plan usage is pulled, never read off `rate_limit_event`.** That event carries no
  utilization at steady state — only `status` is required — so a strip built on it renders
  nothing. It is a signal that a pull is due. Numbers come from `AgentProvider.fetchUsage`
  (no session needed, used at activation) or `AgentRun.usageWindows` (the live query). Its
  `resetsAt` is epoch **seconds** and its `utilization`, when present, is a **0–1 fraction**;
  the structured response uses ISO strings and **0–100**. Do not mix the two scales.
- **Diff content comes from git; diff attribution comes from the transcript.**
  Git sees one dirty tree when three sessions share a root, so a file's owner is
  whichever sessions' canonical `file-edit` tool calls claimed its path — never
  inferred from git. A change with no tool call behind it (a shell command, a
  build, the user) is **unattributed**, and says so. Claims are never persisted:
  they describe a tree at an instant, and a restored claim would describe an
  install nobody checked this launch, the same reason a failed model probe never
  reaches the catalog table. `SessionManager` rebuilds the pre-launch half from the
  JSONL on demand. Attribution is recorded **above** the subagent early return in
  `agent-session.ts`, unlike relocation: a subagent's edit changed *this*
  session's tree and is this session's change on disk.
- **The review tab is a second client, not a second source of truth.** It
  registers on the `PostBus` with `REVIEW_WANTS`, but that allow-list governs
  only `SessionManager`'s fan-out (`sessions-changed`, `session-status`,
  `fleet-diff`) — a new message type posted through the manager defaults to
  not reaching review, and `session-patch` never will, because the review
  client simply never asks for it. It is not the whole story, though:
  The review tab's link also carries its own `MessageRouter` (daemon-side, or local in-process), whose `emit` posts straight
  to the same webview outside the bus entirely — that is how `hydrate` and
  `editor-context` actually reach this client, each in direct answer to a
  message it sent (`ready`). The allow-list is what stops an *unsolicited*
  broadcast from reaching review; a request this client makes gets its answer
  regardless of the allow-list. (`'hydrate'` is correspondingly absent from
  `REVIEW_WANTS`: nothing ever `bus.post`s one, only the router's `emit`
  does, so listing it there would claim a fan-out path that does not exist.)
  Visible-set gating stays in `SessionManager` and is not re-decided anywhere
  else. Its view state (collapse, opened rows) is deliberately ephemeral: both
  describe a reading position in a list that re-reads itself while agents
  work, so a restored one would describe a tree nobody checked this launch.
- **One digest per session, one writer.** `DigestService` alone assigns a `SessionDigest`; the
  history tab's `SessionState.summary` is a projection of it and the FTS row is derived from
  it, so history and recall cannot disagree. Writing one never touches `updatedAt`.
  **Only hidden sessions are stored, recalled or primed**: a session is hidden when no pane shows
  it (the header X, an unchecked roster row, or `marcode__close_session`). One shown in a pane is
  projected for the history tab and never written to `memory.sqlite`, and showing a hidden one
  removes its row. There is no archived state; `SessionState` carries no such flag.
  **Recall is scoped to a workspace folder**: priming and `marcode__recall` only see sessions whose
  cwd is inside the innermost open workspace folder containing the caller's cwd (or the cwd itself
  when none does), **or** whose `projectId` (normalised git `origin`, persisted on `SessionState`) matches the
  caller's, so every clone and worktree of a repo shares one memory. Another workspace's sessions are read from
  its own `memory.sqlite` through `ProjectMemory`, never written: each file has its own host as its only writer,
  and schema changes there are additive only, since an older build sharing the file drops both tables on a
  `user_version` mismatch. **Other devices' sessions** are recalled only by project: a device publishes a session's
  memory (digest, searchable text, first 40 items, capped at 512 KB) when it is hidden and withdraws it when shown or
  deleted; the machine's lease-holding `SyncEngine` pushes `~/.marcode/sync/state.sqlite`'s outbox and imports into
  `remote-memory.sqlite`, whose rows carry a `remote:` cwd so no folder scope ever matches them. The LLM summarizer runs only on hidden sessions, always falls back to the
  extractive digest, and its run is started `withoutSelfControl`: no `marcode__*` tools on any
  provider, and no trace in the vendor CLI's own history (Claude `persistSession: false`, Codex
  ephemeral thread, OpenCode session deleted after the run). On Claude it also loads no user
  settings or built-in tools; Codex and OpenCode still load their own user config.
  `marcode.memory.enabled = false` removes the store, service, priming and recall tools
  entirely; the history tab then keeps the legacy in-memory extractive summary.
- **Pin and summary are host state on `SessionState`, and neither writes `updatedAt`.**
  `updatedAt` is the history tab's sort key and the summary cache's key
  (`summary.forUpdatedAt !== updatedAt` means stale), so a pin toggle or a summary refresh
  that bumped it would reorder the list under the reader and invalidate the very cache it
  just filled. The summary is a rebuildable cache derived from the JSONL, never a source of
  truth. The history tab's sort/filter is deliberately ephemeral for the same reason the
  review tab's collapse state is.
- **`finishedAt` marks an open pane whose turn ended normally and that the user has not been back to.** The host sets it
  once nothing is queued, parked or running behind the turn; only a client's `mark-seen`, a new turn or closing the pane
  clears it. Clients send `mark-seen` on real input, never on automatic focus, and never derive it from
  `focusedSessionId`. Open means a leaf of the host's layout, not `visible`, which a mounting sidebar briefly empties. It
  never moves `updatedAt` and never syncs. A session handed to another machine is the one remote row that carries it: set here
  when its published `turnEndedAt` is not the one last seen here (compared for equality, never against this clock).
  `client-core/unseen-finished.ts` decides who shows it and who is counted.
- **ACP is the protocol layer, not a provider.** `src/providers/acp/` may not
  import anything vendor-specific; a new ACP agent is a spawn recipe plus a
  `map-tools.ts`. Client capabilities stay `false` for fs and terminal — an
  agent that calls them anyway falls back to its own IO, which is what keeps
  diff attribution reading the transcript instead of our writes.

## UI: shadcn is mandatory

**Use shadcn components. Never raw HTML controls in feature code.**

No bare `<select>`, `<button>`, `<input>`, or `<textarea>`. Use `Select`, `Button`,
`Input`, `Textarea`, `DropdownMenu` and friends from `@/components/ui/*`. If a control you
need is not vendored yet, vendor it — do not hand-roll it and do not reach for a raw
element "just this once".

- The registry is **Base UI**-backed (`@base-ui/react`), **not Radix**. Import parts from
  the vendored file. Do not mix in Radix packages.
- Primitives are vendored into `src/webview/components/ui/`. Tailwind picks them up through
  the esbuild plugin — no config change needed when you add one.
- **Compose classNames with `cn` from `@/lib/utils`** — never template literals or string
  concatenation. Conditional segments are arguments (`cn('h-7', active && 'border-destructive')`),
  not interpolations. `cn` is `twMerge(clsx(...))`, so it resolves conflicting Tailwind
  utilities; a template literal leaves both in the class list and lets source order decide,
  which silently breaks any conditional override of a base color or size.
- **Prefer the short Tailwind utilities for plain token lookups**: `border-border`,
  `bg-muted`, `text-muted-foreground`. The `@theme inline` block in
  `src/webview/index.css` registers every token under the `--color-*` namespace, so
  `bg-[var(--color-muted)]` is just a worse spelling of `bg-muted` — don't write that.
- **Arbitrary values are fine when you need a computation the utility scale can't
  express.** shadcn's own vendored source does this, and matching it is correct:
  `rounded-[min(var(--radius-md),10px)]`, `bg-[color-mix(in_oklch,var(--secondary),var(--foreground)_5%)]`.
  The test is whether a plain utility would say the same thing — if it would, use it; if
  the value is derived (`min()`, `calc()`, `color-mix()`), reach for the arbitrary value.

## UI changes go through impeccable

**Every change to the webview UI is checked with the `impeccable` skill before it is
called done.** Not just new surfaces — a moved button, a changed label, a new state, a
restyled card. The skill is the quality gate for this panel, the same way `yarn lint` is
the gate for the code.

- **Before building** a new surface or reshaping an existing one, invoke the skill and let
  it route: `shape` to plan the UX, or its new-work flow for a replacement visual world.
- **After changing** any file under `src/webview/components/`, run the mechanical detector
  over what you touched:
  `node <impeccable-skill-dir>/scripts/detect.mjs --json <changed files>`
  Exit 0 is clean, exit 2 means findings. A non-zero exit is a failing check, not a
  suggestion.
- **Periodically, and before merging a UI branch**, run `critique` over `src/webview` and
  compare against the previous run already sitting in the working tree's
  `.impeccable/critique/` (that directory is gitignored — a fresh clone has no baseline
  until `critique` has run there at least once). The score is expected to go up, never
  down.
- Remember the mode: this panel is **Operate**, not Persuade. The visitor is completing a
  task in a 300–500px sidebar during a long-running agent turn. Scanability, consistency,
  native VS Code expectations and that real usage scene outrank expression. Brand lives in
  precise details, not in decoration.

The detector only catches mechanical tells. It passing is necessary, not sufficient — a
clean scan over an under-designed surface is exactly what the 2026-08-13 critique found.

## Test RAM guard

`yarn test:unit` and `yarn test:dom` run through `scripts/run-tests-ram-guard.mjs`
(plain `node`, no shell — a bash shim used to front it and broke test runs under
any sandboxed shell whose PATH doesn't resolve a working `bash`, for no benefit:
the guard's own path resolution and Windows memory/kill calls were already pure
Node), which polls the real mocha process's memory (RSS / `WorkingSet64`, not the V8 heap —
a heap cap does not bound this) and kills the whole process tree if it crosses
2048MB, instead of a bad assertion (e.g. handing a DOM node/list straight to
`assert.strictEqual(..., null)` — see `scripts/check-dom-null-asserts.mjs`) taking
the machine down. Killed runs exit 137. Bypass with `yarn test:unit:raw` /
`yarn test:dom:raw` only when deliberately debugging the guard itself — always use
the guarded `test:unit`/`test:dom` otherwise.

## Conventions

- Conventional-commit prefixes: `feat:`, `fix:`, `test:`, `chore:`, `docs:`. Commit after
  every task.
- Extension host target: Node 22 and the VS Code version in `engines.vscode`, the oldest one supported.
  `@types/vscode` must match it (`yarn vscode:check`, run in CI); raise both with `yarn vscode:bump <x.y.z>`,
  only when a newer API is needed, since users on an older VS Code stop getting updates.
- `yarn lint`, `yarn check-types` and `yarn run compile` must all pass before a commit.
