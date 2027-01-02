# Sandboxes

A sandbox is a Linux machine that Marcode makes for one session and deletes afterwards. It comes from a **provider**. [Boat](https://boat.dev) is built in.

## Handing a session to one

Choose **New sandbox on Boat** in the hand-off dialog (the pane's ⋯ menu, or `m` in the terminal's session list). Marcode makes the machine, checks its logins, installs itself there, clones the repository, connects it to your sync server and then hands the session over like to any other computer, unpushed work included. That takes a minute or two. You can keep working in the session meanwhile, and **Cancel** deletes the machine. Keep this computer on until the pane says that the session is on the sandbox.

What you need: [sync](sync.md) with a server the sandbox can reach, a repository whose origin is not a folder on this computer, and a session of your main Claude or Codex account. The dialog says what is missing. `claude` or `codex` must be installed in the provider's machines; Boat's have both.

**Move back** brings the session and its code home. The sandbox is then deleted, unless something is left in it that exists nowhere else: uncommitted files, commits that are not on their remote or a git stash, in this repository, a submodule or any other repository on the machine, or another session. Then it is stopped and kept, and the session says why. `marcode sandbox start` brings it back if you want to have a look; Boat keeps the files of a stopped sandbox for a limited time. **Two things go with the sandbox without a question**: files git ignores (like `.env` or build output), and files outside any repository. If a set-up fails or this computer goes off halfway, Marcode deletes what it made, at its next start at the latest. A sandbox that had the session is never deleted without you, except by that Move back. When one cannot be deleted, Marcode says so and keeps trying; `marcode sandbox list` shows what still exists.

A sandbox can read everything you sync while it exists, and is on your sync server as a device that can write to this one session only. Deleting it takes that access away and changes the sync key.

## Stopping and starting

A sandbox turns itself off once it has had nothing to do for 30 minutes (`idleMinutes` in [the settings](#the-settings)), whether any of your computers is on or not. A running turn, something the agent left running in the background, a question or an approval that waits for you, and anything it has not sent to your sync server yet keep it on. While the sync server cannot be reached it stays on too, for three hours at most; what it could not send stays on its disk and goes at the next start. One that cannot turn itself off is stopped by one of your computers as soon as one is on.

The pane then says **Stopped on Boat**. Write a message there and Marcode starts the sandbox first, which takes up to a minute or two, and then sends it; **Move back** starts it too. Another computer of yours can do the same when it has the same Boat account set up; without it, the session there reads as offline. If a sandbox cannot be started, the message stays in the pane as not sent, with the reason. **Move back** then also offers to take the session over, without what only the sandbox has.

Boat keeps the files of a stopped sandbox for 14 days. In the last three the pane says until when, with **Move back** and **Keep longer**, which starts the sandbox; it turns itself off again once it is idle, and the 14 days begin anew. Once a sandbox is gone you can still read the conversation, and **Take over…** goes on here without code that was only there.

## Seeing and deleting them

The Sync dialog (`/sync`) lists your sandboxes with the session each one has, its state, **Stop**, **Keep longer** and **Delete…**. Every computer that has the same provider account set up shows the same list and can do the same. **Delete sandbox…** is also in the menu of the session's pane. Deleting loses code that you have not moved back; the conversation stays.

## Setting up Boat

You need a paid Boat account: on a free trial Boat stops every sandbox after two hours at most, in the middle of work. The `boat` commands below are its [CLI](https://docs.boat.dev); the dashboard can do the same.

1. **Connect your logins** on Boat's dashboard: GitHub, and Claude or ChatGPT (for Codex), whichever your sessions use. They stay with Boat, which puts them into the sandboxes.
2. **Make an environment for Marcode**, so that its sandboxes get these logins and nothing else of yours:

   ```
   boat env new marcode --safe-for-third-parties false
   boat env set marcode --github true --agents-credentials true --boat-credentials true --secrets true --inbound boat-only
   ```

   `--boat-credentials` lets a sandbox stop itself when it has nothing to do. `--inbound boat-only` closes it to the internet. Secrets your project needs can go into this environment.
3. **Make a key that reaches only this environment.** `boat env list --json` shows its id:

   ```
   boat api-key create marcode --ttl 365d --env <environment-id> \
     --actions sandbox.create,sandbox.read,sandbox.stop,sandbox.resume,sandbox.delete,exec,account.read
   ```
4. **Give the key to Marcode**, and check that everything works. The check makes one small sandbox, takes less than a minute and deletes it:

   ```
   marcode sandbox add boat
   marcode sandbox test
   ```

Do step 3 and 4 on each PC that should make, start or delete sandboxes. Keys are never synced.

Options of `add boat`: `--environment <name>` when yours is not called `marcode`, `--name <name>` to set up a second one. The size of the machines is `size` in `config.json`, one of Boat's types.

## A sync server on your Tailscale network

When the address of your sync server is on a [Tailscale](https://tailscale.com) network, sandboxes have to get onto it too. Marcode does that: each one joins with a key that works once and for ten minutes, and is taken off the network when it is deleted. You set it up once:

1. **Say what a sandbox may reach**, in the access controls of Tailscale's admin console: your sync server and nothing else. `100.x.y.z` is the server's Tailscale address, and 443 its port.

   ```json
   {
     "tagOwners": { "tag:marcode-sandbox": ["autogroup:admin"] },
     "hosts": { "marcode-sync": "100.x.y.z" },
     "grants": [
       { "src": ["autogroup:member"], "dst": ["*"], "ip": ["*"] },
       { "src": ["tag:marcode-sandbox"], "dst": ["marcode-sync"], "ip": ["tcp:443"] }
     ]
   }
   ```

   A new Tailscale network has one rule that lets everything reach everything. Replace it, as the first grant here does for your own devices (add the tags of any tagged ones you have): with it an agent in a sandbox could open connections to your computers, and Marcode refuses to go on. If your network sets its own DNS server, allow port 53 of that one too.
2. **Make an OAuth client** in the console under **Trust credentials**, with write access to **Auth Keys** and **Devices Core**, both for the tag `tag:marcode-sandbox`. It can make and delete devices, so its secret stays on this computer (`~/.marcode/sandboxes/tailscale.json`, mode 0600) and never goes into a sandbox.
3. **Give the secret to Marcode** and check it, with Tailscale running on this computer:

   ```
   marcode sandbox tailscale
   marcode sandbox test
   ```

Before Marcode puts anything into a sandbox, it opens a port on this computer and lets the sandbox try to reach it over Tailscale. If that works, the sandbox is deleted and you are told to fix the rule. The check covers one port of this computer only, and a firewall here can hide an open rule, so keep the rule above even when the check passes. Use the server's Tailscale name or address in Marcode: behind a domain of your own it is not recognised as being there.

The machines need `/dev/net/tun`. Boat's have it; a Docker container needs `--cap-add NET_ADMIN --device /dev/net/tun`. Do steps 2 and 3 on each computer that should make sandboxes.

## Commands

| Command | Effect |
|---|---|
| `marcode sandbox add boat` | asks for the key, asks Boat whose it is and saves it. Whether it may make sandboxes, and whether the environment exists, only `test` shows. Running it again replaces the key |
| `marcode sandbox test [name]` | checks every rule below on a real machine, then deletes it |
| `marcode sandbox secret <name> <variable>` | asks for a login that new sandboxes get, see [below](#the-settings) |
| `marcode sandbox tailscale [--remove]` | asks for the OAuth client that puts sandboxes on your Tailscale network, [see above](#a-sync-server-on-your-tailscale-network), or forgets it |
| `marcode sandbox list` | the machines this PC made, with their state |
| `marcode sandbox start <sandbox>` | starts a stopped one, and Marcode in it |
| `marcode sandbox stop <sandbox>` | stops one and keeps its files |
| `marcode sandbox delete <sandbox> --yes` | deletes one with everything in it |

`<sandbox>` is its name, its id or the start of either, three letters at least. Every machine is written down in `~/.marcode/sandboxes/machines/` before it is made, so none is forgotten when something breaks halfway.

## The settings

```json
{ "sandboxes": { "boat": { "type": "boat", "environment": "marcode" } } }
```

- `env`: logins to pass along when the provider does not have them, from `CLAUDE_CODE_OAUTH_TOKEN` (made by `claude setup-token`), `OPENAI_API_KEY` and `GITHUB_TOKEN`. `marcode sandbox secret boat GITHUB_TOKEN` asks for the value and adds the name here.
- `idleMinutes`: how long a sandbox may have nothing to do before it turns itself off, 30 by default and at least 5. Counts from the next start of a sandbox.
- `marcode`: an address to download the program from, when it should not be the release this computer runs.
- `reachesServer`: `true` when the machines can reach a sync server on a private address. Without it Marcode takes for granted that they cannot, and puts them on [your Tailscale network](#a-sync-server-on-your-tailscale-network) when the server is there.

Keys and logins are in `~/.marcode/sandboxes/credentials.json` (mode 0600), never in `config.json`. Changes count at once, without a reload.

## What a provider must do

Eight operations, and it knows nothing about sessions, git or agents. `marcode sandbox test` checks these rules, except for the logins and how long a stopped machine keeps its files.

| Operation | Rule |
|---|---|
| `describe` | Says whose account it is, which of the logins `claude`, `codex` and `github` its machines can bring, and, if there is one, the command that stops a machine from inside |
| `create` | Makes a machine for a key. The same key again returns the same machine, never a second one. Says apart when it was refused and nothing was made |
| `find` | The machine made for a key, or none. Never makes one. The key has to be put on the machine by the very request that makes it, as its name, label or tag: a list written afterwards misses the one that was being made when something broke |
| `run` | Runs a shell command with the given input, and returns output, errors and exit code apart. Waits for a machine that is starting |
| `status` | `starting`, `running`, `stopped` or `gone`, and when a stopped one loses its files |
| `start`, `stop` | Files survive, running programs need not. Both are fine when already done. `stop` ends when the machine is stopped, and fails if it is not |
| `delete` | Ends when the machine is gone. Fine when it already was |

The machine is Linux with glibc on x64 or arm64, has `bash`, `git`, `curl` and `sudo`, and reaches the internet. Commands run as a normal user who can `sudo` without a password. It needs no open ports and does not have to restart anything by itself.

There are two ways to add one: a program of your own, as below, or a built-in provider for everybody. The latter is one class that implements `SandboxProvider` (`src/sandbox/types.ts`), one `type` in `src/sandbox/config.ts` and one case in `src/sandbox/providers.ts`.

## Your own provider

Any program can make the machines: a script around your cloud's CLI, a virtual machine on a server at home, Docker. Name it in `~/.marcode/config.json`, with whole paths, since Marcode may not have the `PATH` of your shell:

```json
{ "sandboxes": { "my-vms": { "type": "command", "command": ["/usr/bin/python3", "/Users/me/my-vms.py"], "label": "My VMs" } } }
```

`label` is the name Marcode shows; the other [settings](#the-settings) count here too. Then run `marcode sandbox test my-vms`: it checks the rules above on a real machine, deletes it, and says which rule was broken.

On Windows put the interpreter of a script in front (`py`, `cmd /c`, `powershell -File`). Marcode runs the program once per operation, in your home directory, without a shell, with the operation as the last argument. It writes one JSON object to its standard input and reads one from its standard output. **Exit code 0 means it worked.** With any other, what the program wrote to standard error is shown to you as the reason.

| Operation | Gets | Answers |
|---|---|---|
| `describe` | `{}` | `{ "version": 1, "account": "…", "logins": ["claude", "github"], "stopSelf": "sudo poweroff" }` |
| `create` | `{ "key": "…", "name": "…" }` | `{ "id": "…" }`, which is a text, or `{ "refused": "why" }` when it is certain that nothing was made |
| `find` | `{ "key": "…", "name": "…" }` | `{ "id": "…" }`, or `{ "id": null }` when there is none |
| `run` | `{ "id": "…", "command": "…", "stdin": "…", "timeoutSeconds": 600 }` | `{ "exitCode": 0, "stdout": "…", "stderr": "…" }`. A command that fails is an answer, not a failure of the program |
| `status` | `{ "id": "…" }` | `{ "state": "stopped", "expiresAt": "2027-01-31T12:00:00Z" }`; `expiresAt` only when its files will be deleted |
| `start`, `stop`, `delete` | `{ "id": "…" }` | `{}` or nothing |

- **`version`** is the version of these rules. A later Marcode that changes them says so instead of guessing.
- **`account`** is one text for all computers that can manage the same machines, and a different one for any other: your program's own name and the cloud account's id, for example `my-vms:1234`. Two computers with the same text and a `command` provider show and delete each other's sandboxes.
- **`logins`** are the ones the machines already have. Leave it out when there are none, and pass them along with `marcode sandbox secret my-vms CLAUDE_CODE_OAUTH_TOKEN`.
- **`stopSelf`** is a shell command that stops the machine from inside it. Have one if you can. Without it a sandbox with nothing to do waits for one of your computers to stop it, and one whose Marcode broke runs until you stop it in the Sync dialog.
- **When the program cannot tell, it must fail.** A `find` that answers `null`, or a `status` that answers `gone`, makes Marcode forget a machine that may still cost money.
- **`run` is called right after `create`**, so it waits until the machine is ready for it. When `timeoutSeconds` are over it ends the command in the machine, and fails.
- **`stop` and `delete` end when it is done**, not when the cloud took the request. Marcode asks for the `status` after a `delete`, and keeps the machine on its list unless that is `gone`.
- Pass input and output on as bytes, not as text: a changed line end breaks a login.
- What the program leaves running, such as a virtual machine, needs its output sent elsewhere and a session of its own (`setsid`, `nohup`).
- `command` in `run` is for `bash`, and can hold anything: pass it on as one argument, never pasted into another command line. `stdin` can hold logins: do not log it.
- `create`, `start`, `stop` and `delete` may take ten minutes, `run` its `timeoutSeconds` and one minute more, the others one minute. After that the program is ended.

[`examples/docker-sandbox`](../examples/docker-sandbox) is a complete one in a page of Python. It makes Docker containers on your own computer, which keeps an agent away from your files but stops with your computer:

```
docker build -t marcode-sandbox examples/docker-sandbox
```

```json
{ "sandboxes": { "docker": { "type": "command", "command": ["/usr/bin/python3", "/path/to/examples/docker-sandbox/docker-sandbox.py"], "label": "Docker" } } }
```

`MARCODE_SANDBOX_DOCKER_ARGS` in the environment adds options to `docker run`, such as `--memory 4g --cpus 2`. As the command in `config.json`: `["/usr/bin/env", "MARCODE_SANDBOX_DOCKER_ARGS=--memory 4g", "/usr/bin/python3", …]`.
