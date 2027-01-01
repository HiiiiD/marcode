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

## Commands

| Command | Effect |
|---|---|
| `marcode sandbox add boat` | asks for the key, asks Boat whose it is and saves it. Whether it may make sandboxes, and whether the environment exists, only `test` shows. Running it again replaces the key |
| `marcode sandbox test [name]` | checks every rule below on a real machine, then deletes it |
| `marcode sandbox secret <name> <variable>` | asks for a login that new sandboxes get, see [below](#the-settings) |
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
- `reachesServer`: `true` when the machines can reach a sync server on a private address. Without it Marcode takes for granted that they cannot.

Keys and logins are in `~/.marcode/sandboxes/credentials.json` (mode 0600), never in `config.json`. Changes count at once, without a reload.

## What a provider must do

Seven operations, and it knows nothing about sessions, git or agents. `marcode sandbox test` checks these rules, except for the logins and how long a stopped machine keeps its files.

| Operation | Rule |
|---|---|
| `describe` | Says whose account it is, which of the logins `claude`, `codex` and `github` its machines can bring, and, if there is one, the command that stops a machine from inside |
| `create` | Makes a machine for a key. The same key again returns the same machine, never a second one. Says apart when it was refused and nothing was made |
| `find` | The machine made for a key, or none. Never makes one |
| `run` | Runs a shell command with the given input, and returns output, errors and exit code apart. Waits for a machine that is starting |
| `status` | `starting`, `running`, `stopped` or `gone`, and when a stopped one loses its files |
| `start`, `stop` | Files survive, running programs need not. Both are fine when already done. `stop` ends when the machine is stopped, and fails if it is not |
| `delete` | Ends when the machine is gone. Fine when it already was |

The machine is Linux with glibc on x64 or arm64, has `bash`, `git`, `curl` and `sudo`, and reaches the internet. Commands run as a normal user who can `sudo` without a password. It needs no open ports and does not have to restart anything by itself.

A new built-in provider is one class that implements `SandboxProvider` (`src/sandbox/types.ts`), one `type` in `src/sandbox/config.ts` and one case in `src/sandbox/providers.ts`.
