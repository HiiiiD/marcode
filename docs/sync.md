# Device sync

Marcode can sync between your machines through a server **you** run. The server stores only
encrypted data: it never sees a transcript, a digest, a key or a pairing secret.

Once paired, your memory follows you to every machine, other machines' sessions show up
live, and a session can move to another machine and continue there, or be handed to one with its unfinished code.

## Set up in 5 minutes

You need a small always-on Linux box with Docker (a VPS, a home server, a Raspberry Pi) and one
of the following:
- a DNS name pointing at it, with ports 80 and 443 open;
- or a [Tailscale](https://tailscale.com) tailnet with MagicDNS and HTTPS certificates turned on.
  [Sandboxes](sandboxes.md#a-sync-server-on-your-tailscale-network) can join it too.

Copy [`deploy/sync-server/`](../deploy/sync-server/) to the box. Then:

```sh
cp .env.example .env
# Public DNS name: set MARCODE_SYNC_DOMAIN
docker compose up -d
# Tailscale instead: set TS_AUTHKEY and MARCODE_SYNC_TAILNET
docker compose -f compose.tailscale.yml up -d
```

Caddy (or `tailscale serve`) gets the HTTPS certificate on its own. The server prints a ready
setup line and keeps a copy in its data directory until the line is used:

```sh
docker compose exec sync cat /data/bootstrap-code.txt
# marcode sync setup https://sync.example.com MRB-XXXXXX-…
```

Run that line on your first machine, then [pair the rest](#pair-your-machines).

**On Windows or macOS** the same files run under Docker Desktop. Use `compose.tailscale.yml`: the
Tailscale container joins your tailnet in userspace mode, so nothing is opened on the router or the
firewall, and only devices on your tailnet can reach the server. Turn on "Start Docker Desktop when
you sign in"; `restart: unless-stopped` brings the server back after a reboot. Every device you
pair needs Tailscale too. `compose.yml` (Caddy) would need a public DNS name and ports 80 and 443
forwarded to that machine, which is rarely what you want for a home PC. The image is
`ghcr.io/hiiiid/marcode-sync-server`, built for amd64 and arm64 on every release. Set
`MARCODE_SYNC_VERSION` in `.env` to pin a release. To update, run `docker compose pull && docker compose up -d`.
Your data stays in the `sync-data` volume; back it up like any other.

## Run the server

To run it without the compose files, pick one:

```sh
marcode sync-server --data ~/marcode-sync --port 8787            # the marcode binary
node dist/sync-server.js --data ~/marcode-sync --port 8787       # after `yarn run compile`
docker build -f Dockerfile.sync-server -t marcode-sync .         # after `yarn run compile`
docker run -d -p 8787:8787 -v marcode-sync:/data marcode-sync
```

It listens on `127.0.0.1` by default; pass `--host 0.0.0.0` to accept other machines.

**Put HTTPS in front of it.** The server speaks plain HTTP. Clients refuse `http://` except on
loopback, LAN (`10/8`, `172.16/12`, `192.168/16`), Tailscale (`100.64/10`) and `*.local` addresses.
Caddy (`reverse_proxy 127.0.0.1:8787`) or `tailscale serve` are the easy ways.

While no device is enrolled, every start prints a one-time **bootstrap code** (`MRB-…`) as a full
`marcode sync setup` line. It also writes the line to `bootstrap-code.txt` in the data directory,
and deletes that file once the code is used. Pass `--url https://sync.example.com` (or set
`MARCODE_SYNC_URL`) so the line carries the server's real address instead of a placeholder.

## Pair your machines

```sh
marcode sync setup https://sync.example.com MRB-XXXXXX-…   # first device; creates the encryption key
marcode sync pair                                           # on a paired device: prints a join command
marcode sync join https://sync.example.com MRC-XXXXXX-…    # on the new device
```

A pairing code works once and expires after 15 minutes. It carries the secret that unlocks the
encryption keys, so send it over something you trust. The server only ever sees its first part.

Pass `--name <name>` to `setup` or `join` to name the device; the default is the hostname.

## What syncs

Your **memory**: once you close a session (the pane's X, or unchecking it in the roster), its digest,
its searchable text and the start of its transcript are uploaded, encrypted. Every other paired
machine imports them, and recall and priming in any clone or worktree of the **same repository**
find them, even while the machine they came from is switched off. Reopening or deleting a session
withdraws it everywhere.

Your **sessions**: every session of a shared repository is uploaded as it runs
(its transcript once each write reaches disk, its title, status and branch when they change).
The history tab of every other machine with a clone of that repository lists them after its own,
one group per device ("PC-desk · online", or "Laptop · offline, last seen 14:32"); the terminal
roster lists them dimmed, with the device name. Opening one shows its transcript and follows it
live: an answer shows while it is being written, and everything else a few seconds after it is done. You can also [work with it from there](#working-with-another-devices-session).
You cannot pin or delete it from there, and a session on a device that is offline reads as idle. Deleting a session removes it everywhere.
Side chats are never uploaded, and subagents travel inside their parent. Attachments travel when a session moves.

What does not sync: sessions in a repository without a git remote, repositories marked "Keep
separate", and project ids listed in `sync.excludeProjects`. Sessions you closed before pairing
upload the first time each workspace is opened afterwards.

One host per machine does the uploading and downloading (a lease in `~/.marcode/sync/`); if that
window or daemon exits, another takes over within half a minute. Work done while offline waits in
`~/.marcode/sync/state.sqlite` and goes up when the server is back.

## Working with another device's session

Open another device's session and, if that device accepts work (see [below](#reach-a-pc-while-marcode-is-closed)), the composer sends to it. The session keeps running on its own machine, with its own files and settings. From here you can send a message, stop the turn, answer an approval or a question, cancel a queued message, and change the model, effort or permission mode.

- What you sent stays above the box as "Sending to PC-desk" until that machine confirms it. If it did not get through you see **Not sent**, or **May not have arrived** when nobody can tell, with Retry and Discard (`Ctrl+R` and `Ctrl+X` in the terminal). Closing Marcode here drops anything still unsent.
- A message never runs twice, and one that waited more than ten minutes does not run at all.
- Files, `@` mentions, `!` commands, side chats, `/context` and `/mcp` only work on the machine the session runs on.
- A machine that does not accept work can still be stopped from here, and nothing else. Offline machines, and ones with an older Marcode, are read-only.
- Keep the extension and the terminal program on the same version on a machine you work with this way: an older one running beside a newer one can drop what other devices send.
- Bypass permissions cannot be turned on from another device unless that machine sets `sync.allowBypass` in its `config.json`.

## Handing a session to another machine

Start something here and let another machine finish it: open the pane menu and pick **Hand off to another machine…**, or press `m` on the session in the terminal roster. Choose the machine, write what it should do next (or leave it empty to only move the session), and hand it off.

The other machine has to be on, [accept work](#reach-a-pc-while-marcode-is-closed), have a clone of the project and have the same agent. Nothing has to be open on it. A machine that cannot take the session is listed with the reason.

**Your unfinished code goes along.** Commits you did not push and changes you did not commit travel encrypted through your sync server, and land in a new worktree on the other machine, on the same branch (or `<branch>-2` when that name is taken there). Nothing is pushed to `origin`, and your own checkout is left exactly as it is. Good to know:

- Staged and unstaged changes arrive as plain uncommitted changes. Ignored files, stashes and nested repositories stay here.
- It refuses during a merge, a rebase or with conflicts, and when the code takes more than 50 MB. A submodule with changes of its own refuses too.
- The server deletes the code after it has landed, or after seven days.
- An older sync server cannot carry code. The dialog says so; update it with `docker compose pull && docker compose up -d`.

If the session is in the middle of a turn, the handoff waits for it to end, or stops it if you ask. The pane shows how far it got. Until the other machine starts on it you can call it off, and if anything goes wrong the session stays here, usable, with the reason and your message kept for another try. Once it says **You can close this computer**, you can.

If the other machine takes the session and then disappears before its work arrives here, the pane says so and offers **Take back** once that machine has been offline for `sync.takeOverAfterMinutes`, or at once when it is no longer paired. The session continues here from where it left. Should that machine come back, what it did in the meantime stays there as a separate session.

The pane stays where it was. It follows the session live, you can [message it](#working-with-another-devices-session), and it gets the finished mark when the other machine is done. A session handed to this machine does not open a pane here; you find it in History and in the roster. While this machine has handed-over work running, its background process stays up until that work ends.

### Moving it back

**Move back** above the message box (or **Move back here…** in the pane menu and in History, or `m` in the terminal roster) fetches the session with everything done on the other machine.

- The code goes back into the checkout it left when that is still as you left it: same branch, same commit, same files, and no other session at work in it. New commits land on the branch under the name it has here, and uncommitted changes arrive uncommitted.
- Otherwise your checkout is not touched and the code gets a new worktree. The dialog says why, and so does a note in the transcript.
- Before your checkout is updated, its files are saved in a hidden git ref for 14 days. `git for-each-ref refs/marcode/kept` lists them; `git stash apply <ref>` brings one back. If a move back is undone after you already changed files there, a message names the ref that has your changes.
- A checkout that hides files from git (a sparse checkout, `skip-worktree`) is never updated in place.
- The worktree on the other machine stays there. Moving back also works after that machine stopped accepting work.
- If the other machine is offline you can take the session over after the usual wait. What was not pushed from there is then missing, and your folder is as you left it.

## Moving a session

A session can move to another paired machine and continue there. The move starts on the machine that should run it: **Move here…** on the other device's row in the History tab, or `m` on it in the terminal roster. The dialog lists this machine's checkouts of the project (folder and branch), says whether the agent thread comes along, shows the progress, and opens the session in a pane once it has landed.

- **Move here** (the owner is online): the owner finishes its current turn, or stops it if you ask, then hands the session over. Unfinished code comes along, under [the same rules](#handing-a-session-to-another-machine) as a handoff. It refuses while the session has running subagents or an open side chat.
- **Take over** (the owner has been offline for `sync.takeOverAfterMinutes`, 10 by default): the session continues from the last state that reached the server. A turn that was running on the dead machine is lost. Code that was not pushed from that machine is not here.

You pick the checkout it lands in: one already on the session's branch, the last one you picked, or a new worktree for that branch. When there is unfinished code to carry it is always a new worktree. Both machines run `git fetch origin` for this, the only network git command Marcode runs.

Claude sessions keep their agent thread: it is uploaded at every turn end, and its paths are rewritten for the new checkout and operating system. Codex and OpenCode sessions restart from the transcript, and a note in the transcript says which of the two happened. Attachments come along on a move; a take over finds only what the owner uploaded before it went offline, so attachments may be missing.

Images in tool results sync when they fit a record (512 KB, shared with the rest of the item). A larger one shows "Could not load this image" on the other device until the session is moved there; a move brings the newest 32 MB of images.

Exactly one machine owns a session at a time: the server keeps an owner record that only a compare-and-swap claim can change. A machine that comes back after being taken over gives the session up. Anything it wrote that never reached the server is kept as a new session, titled "… (from PC-desk, offline)".

## Reach a PC while Marcode is closed

By default other devices can read this machine's sessions, stop them, and move one away while its project is open here, and nothing more. Turn on **Accept work from my other devices** in the Sync dialog (`a` in the terminal's), or run:

```sh
marcode machine enable     # also starts it at every login
marcode machine status     # is it on, is it listening, does it start at login
marcode machine disable
```

A small background process then listens for your paired devices and opens the project in the background when one sends it a message or asks for a session of it. It is off until you turn it on, on each machine by itself, and it needs the `marcode` terminal program (the VS Code extension uses that program too). The machine has to be awake and signed in: a sleeping PC answers nothing.

It starts through launchd on macOS, a systemd user unit on Linux and the Run key on Windows. On a Linux box nobody signs in to, run `loginctl enable-linger` once so it keeps running. Its log is `~/.marcode/machine/listener.log`. Leaving sync turns it off.

A request that waited more than ten minutes is ignored.

## From the panel

Everything above also works from the sidebar and the TUI: run **Marcode: Set up sync** from the
Command Palette, or type `/sync` in a composer. The dialog joins a server with a pairing code (or sets
up a new one), lists your devices with Revoke, shows a pairing code with a live expiry when you add a
device, and lets you choose per repository whether its memory is shared with your other checkouts.

Nothing about sync shows while it is healthy. When the server cannot be reached, or this device was
removed on another one, a small "Sync offline" / "Sync: device removed" note appears under the usage
strip; it opens the dialog.

## Manage devices

```sh
marcode sync devices          # name, id, last seen, which one is this device
marcode sync revoke <id>      # a unique prefix of the id is enough
marcode sync status
marcode sync leave            # remove this device
```

Revoking a device (or leaving) rotates the encryption key: records written afterwards use a key
the removed device never had. What it already downloaded stays with it.

## What the server can and cannot do

It cannot read anything: records, keys and pairing secrets are encrypted on your devices. It also
cannot slip itself in: devices only hand keys to device entries another device vouched for, and
only accept a new key that was signed with the previous one. Since the server is yours, it is still
trusted to keep and order the data; a server that withholds or drops records is not detected.

## What is stored where

| Where | What |
|---|---|
| `~/.marcode/config.json` | `sync.server`, `sync.deviceName`, `sync.acceptWork`, `sync.allowBypass` |
| `~/.marcode/sync/state.sqlite` | the outbox, what was published, per-device cursors |
| `~/.marcode/sync/remote-memory.sqlite` | other devices' memory, for recall |
| `~/.marcode/sync/mirror/<device>/` | other devices' sessions: `sessions.json` and one JSONL per session; `mirror/devices.json` holds who is online, `mirror/machines.json` what each device can do, `mirror/commands/` and `mirror/command-replies/` what is waiting to run or be read |
| `~/.marcode/machine/` | the background listener's lock, status and log |
| `~/.marcode/program.json` | where the `marcode` program is, for the extension |
| `~/.marcode/sync/credentials.json` (0600) | device id, token, device key pair, every encryption key epoch |
| the server's `--data` directory | device names, token hashes, public keys, sealed keys, encrypted records |
