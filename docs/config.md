# Marcode host settings

These settings live in `~/.marcode/config.json` (override the directory with `MARCODE_HOME`). Run **Marcode: Open Config File** to edit it. A change takes a window reload. Keys are nested by the dotted id, minus the `marcode.` prefix (for example `memory.enabled` is `{ "memory": { "enabled": true } }`); `codex.path`, `opencode.path` and `opencode2.path` are `codexPath`, `opencodePath` and `opencode2Path`.

## `enabledProviders`

Which agent providers this window registers. A provider left out is not probed and does not appear in the panel. Takes effect after a window reload.

Default: `["claude","codex","opencode2"]`

## `claudePath`

The Claude Code executable the default Claude provider runs, in VS Code and in the terminal. Empty uses the one bundled with the VS Code extension, or, in the standalone `marcode` program, which bundles none, the `claude` installed on this machine. A provider instance sets its own with `binPath`.

Default: empty

## `providerInstances`

Extra named instances of an existing provider kind — e.g. a second Claude account, or an OpenCode instance pointed at a different config/provider. Non-secret only; secrets stay in OS env vars referenced by `envMap`. Takes effect after a window reload.

Each entry takes `id`, `kind` (`claude`, `codex`, `opencode` or `opencode2`), `displayName`, and optionally `binPath` and `envMap`. Two optional keys give an instance its own mark, so it is not drawn with the same logo as every other instance of its kind: `icon` (one or two characters, such as an emoji or a letter) and `color` (`#rrggbb`, the mark's colour; it needs `icon`). The mark shows before a pane's name whenever more than one provider is configured, and on subagent cards. An `opencode2` instance may also set `OPENCODE2_HOME` in its `envMap` to point at a separate OpenCode 2 data directory.

```json
{ "providerInstances": [{ "id": "claude-work", "kind": "claude", "displayName": "Claude (work)", "icon": "W", "color": "#2f81f7" }] }
```

Default: `[]`

## `systemPrompts`

Custom system prompt per provider or provider instance, keyed by id (`claude`, `codex`, or an id from `marcode.providerInstances`). A plain string replaces the provider's default prompt outright. Claude also accepts `{"preset": "claude_code"}` (optionally with `append`) to keep Claude Code's own default prompt instead of writing one from scratch. OpenCode has no equivalent wire-level hook and is not a valid key here. Takes effect after a window reload.

Default: `{}`

## `codex.path`

Path to the Codex CLI. Leave empty to use `codex` from PATH.

Default: `""`

## `planEditor`

Terminal client only. The command a plan awaiting approval is opened with, given the plan file as its last argument (for example `code -r` or `nvim`). The command is split into arguments (quotes group, no escape characters) and run directly, never through a shell, so the plan path stays a single argument; shell syntax such as pipes or `&&` is not supported, and on Windows use the real executable rather than a `.cmd` shim. The plan opens once per approval request. Empty means the plan stays in the approval card. In VS Code the plan always opens in an editor tab beside the panel, so this key is not read there.

Default: `""`

## `opencode.path`

Path to the opencode binary. Empty means use opencode from PATH.

Default: `""`

## `opencode2.path`

Path to the OpenCode 2 binary. Empty means use `opencode2` from PATH.

Default: `""`

## `usageMirrors`

Copies plan usage from one provider after matching turns in another. Example: ^openai/ usage via Codex, displayed as OpenCode (OpenAI). Takes effect after a window reload.

Default: `[]`

## `shell.aliases`

Names for the shell a `!` command runs through. `!pwsh Get-Date` runs `Get-Date` through the `pwsh` alias; anything else runs in bash. The text after the alias is passed as the last argument. `pwsh` and `powershell` are built in; an entry with the same name replaces one, and `null` removes it. Takes effect after a window reload.

```json
{ "shell": { "aliases": { "zsh": { "command": "zsh", "args": ["-c"] } } } }
```

## `memory.enabled`

Index closed sessions and let agents recall them. Turn off if another memory plugin already does this. Requires a window reload.

Default: `true`

## `memory.summarizer`

How session digests are written. "off" builds them from the transcript with no model call. "llm" runs a hidden agent on session close using the provider, model and effort below. Requires a window reload.

Default: `{"mode":"off"}`

## `projects.overrides`

Every checkout of a repo (clones and git worktrees alike) shares one memory, matched by its `origin` remote. Each entry changes that for everything under `path`, including worktrees inside it: `{"path": "/abs/checkout", "project": "own"}` keeps its memory apart, and `{"path": "/abs/folder", "project": "github.com/owner/repo"}` links a folder (for instance one with no remote, or no git at all) to that project. The deepest matching `path` wins. Requires a window reload.

Default: `[]`

## `sync.server`, `sync.deviceName`

Written by `marcode sync setup` / `marcode sync join`: your sync server's address and this machine's name. `sync.server` must be `https://`, or `http://` on a loopback, LAN or Tailscale address; anything else is ignored with a warning. The device token and the encryption keys are never here: they live in `~/.marcode/sync/credentials.json` (mode 0600). See `docs/sync.md`.

Default: unset (sync off)

## `sync.acceptWork`

`false` by default. Lets your other paired devices reach this machine while Marcode is closed, message its sessions and hand it theirs. Turn it on from the Sync dialog or with `marcode machine enable`, which also starts the listener at login; writing `true` here by hand does not. Setting it to `false` stops the listener. See `docs/sync.md`.

## `sync.allowBypass`

`false` by default. With `sync.acceptWork` on, your other devices can message, answer and change the settings of sessions here, but they cannot switch one to bypass permissions, or approve a subagent that would run in it. A session in bypass that is handed to this machine continues in the agent's default mode instead. `true` allows all three.

## `sync.excludeProjects`

Project ids (as shown in the Sync dialog, e.g. `github.com/owner/repo`) whose sessions never leave this machine, even when sync is on. Projects marked "Keep separate" never sync anyway. Requires a window reload.

Default: `[]`

## `sync.takeOverAfterMinutes`

How long another device must have been offline before one of its sessions can be taken over from here, in whole minutes. Requires a window reload.

Default: `10`

## `sandboxes`

Where Marcode can make sandboxes, by names of your own. Written by `marcode sandbox add`; the keys are kept apart. See [sandboxes.md](sandboxes.md).

- `type`: `"boat"`, or `"command"` for [a program of your own](sandboxes.md#your-own-provider).
- `environment`: the Boat environment whose logins the sandboxes get, `"marcode"` by default.
- `idleMinutes`: when a sandbox with nothing to do turns itself off, 30 by default.
- `env`, `marcode`, `reachesServer`: logins to pass along, another program to install, and whether a private sync server can be reached. See [the settings](sandboxes.md#the-settings).
- `size`: a Boat machine type; Boat's own default otherwise.
- `command`, `label`: for `"command"`, the program with its arguments, and the name Marcode shows.

Default: `{}`

## `review.fileCap`

How many changed files the review tab loads per working tree before showing a "Show more" button. A value over 2000 is clamped; an invalid one falls back to 500. Takes effect after a window reload.

Default: `500`

## `review.pollIntervalMs`

How often, in milliseconds, the review tab re-reads a working tree after it goes dirty. Lower values catch edits sooner at the cost of more frequent git invocations. Takes effect after a window reload.

Default: `750`

## `review.baseRefs`

Extra branch names (e.g. "develop", "trunk") the review tab tries as a working tree's comparison base, after the auto-detected default branch and before the built-in fallbacks (origin/main, origin/master, main, master). Takes effect after a window reload.

Default: `[]`

## `favoriteModels`

Starred model rows, each entry "providerId modelId" (e.g. "opencode gpt-4"). Managed from the New session dialog's star toggle; edit here only to bulk-restore.

Default: `[]`

## `daemon.enabled`

Let the terminal client and the VS Code extension run their host in a per-workspace background daemon so sessions outlive the TUI and a window reload. A change takes a window reload or a restart of the TUI.

Default: `true`

## `daemon.idleMinutes`

Minutes a daemon with no connected client and no running session waits before exiting. A whole number of at least 1. A running daemon keeps the config it started with: the next `marcode` replaces it when it is idle, and otherwise attaches with a warning to run `marcode daemon --stop` once sessions finish.

Default: `10`

## `update.auto`

Let a released `marcode` program install new releases on its own, up to the VS Code extension's version (see [tui.md](tui.md)). It does not affect the VS Code extension, which VS Code updates. `marcode update` works either way.

Default: `true`

## `layout.autoGrid`

When an agent spawns a session (`marcode__spawn_session`, `marcode__spawn_collaborators`) and every pane is taken, rebuild the layout into the grid (rows × columns) that fits the panel best, keeping reading order. Sessions you open yourself (**+ New**, the roster, the fleet and history tabs) always keep the normal placement. A hand-made layout (nested splits) is never rebuilt unasked: the session is placed beside the focused pane as before, and the panel offers to rearrange it into a grid (a notice in VS Code, `^W a` in the terminal). The host sizes the grid from the last size a client reported, so nothing is regridded until a panel has reported one. A change takes a window reload or a restart of the TUI.

Default: `true`

## `claude.claudeAiConnectors`

Whether Marcode's Claude sessions load your claude.ai connectors (Gmail, Drive, Calendar and the like). When `false`, every Claude session and probe Marcode starts runs with `ENABLE_CLAUDEAI_MCP_SERVERS=false`, so those connectors neither connect nor add tools to the context. It only affects sessions Marcode starts: Claude Code in a terminal keeps them. The `/mcp` dialog never lists claude.ai connectors either way. Read when the host starts, so a change takes a window reload (restart the daemon when one is attached).

This default changed: earlier builds loaded the connectors. Set it to `true` to get them back.

Default: `false`

## `theme`

Custom colors for the VS Code panels and the terminal client, from one flat set of names. Values are `#rgb` or `#rrggbb`; an unknown key or invalid value is dropped with a warning. A key you leave out keeps today's color (the VS Code theme in the panels, the terminal palette in the TUI). Takes effect after a window reload (restart the TUI).

```json
{ "theme": { "background": "#1e1e2e", "foreground": "#cdd6f4", "primary": "#89b4fa", "added": "#a6e3a1", "deleted": "#f38ba8" } }
```

| Group | Keys |
|---|---|
| Core | `background` `foreground` `muted` `border` `focus` |
| Surfaces | `pane` `paneActive` `card` `popover` `element` `hover` |
| Actions / status | `primary` `primaryForeground` `secondaryForeground` `danger` `dangerForeground` `added` `modified` `deleted` `renamed` |
| Diff (TUI only) | `diffAddedBg` `diffRemovedBg` `diffContextBg` `diffAddedLineNumberBg` `diffRemovedLineNumberBg` `diffLineNumber` `diffAddedSign` `diffRemovedSign` |
| Syntax (TUI only) | `syntaxComment` `syntaxKeyword` `syntaxString` `syntaxNumber` `syntaxFunction` `syntaxType` `syntaxOperator` `syntaxVariable` `syntaxPunctuation` |
| Markdown (TUI only) | `markdownHeading` `markdownLink` `markdownCode` `markdownQuote` `markdownStrong` |

A specific key beats the broad key it derives from, which beats the automatic color: `diffAddedBg` beats `added`, which beats the terminal's green. `pane` wins over `background` in the panels; `paneActive` is TUI-only. A terminal that does not report its palette is only themed when both `background` and `foreground` are set.

Default: `{}`

## `transcript.density`

How big and how spaced the transcript is. In the panels, prose and your messages follow VS Code's font size and tool rows sit at 12px; `"compact"` / `"comfortable"` scale both, with the transcript's spacing, by about 8% down or up (prose 12px / 14px and tool rows 11px / 13px at VS Code's default 13px). A terminal cannot change its font size, so the TUI applies only the spacing: tool rows stack with no blank line between them and one line separates a message (or an opened card) from what follows; `"compact"` drops that line too, `"comfortable"` leaves two under each message and one between tool rows. Takes effect after a window reload (restart the TUI).

```json
{ "transcript": { "density": "compact" } }
```

Default: `"default"`

## `spawn.preference`

Where `marcode__spawn_session` and `marcode__spawn_collaborators` run the sessions they start when the model does not say. `"auto"` leaves it to the model, and the tool descriptions steer it toward nesting for work it only waits on. `"nested"` makes nested (a card in the caller's transcript, one grouped card for a team) the default and `"pane"` makes a pane the default. An explicit `nested` argument from the model always wins, so a session the user needs to talk to can still be spawned in a pane. Requires a window reload.

Default: `"auto"`
