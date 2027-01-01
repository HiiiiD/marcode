# Sandboxes

A sandbox is a Linux machine that Marcode makes for one session and deletes afterwards. It comes from a **provider**. [Boat](https://boat.dev) is built in.

> So far this sets a provider up and checks it. Handing a session to a sandbox comes next.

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
| `marcode sandbox list` | the machines this PC made, with their state |
| `marcode sandbox stop <sandbox>` | stops one and keeps its files |
| `marcode sandbox delete <sandbox> --yes` | deletes one with everything in it |

`<sandbox>` is its name, its id or the start of either, three letters at least. Every machine is written down in `~/.marcode/sandboxes/machines/` before it is made, so none is forgotten when something breaks halfway.

## The settings

```json
{ "sandboxes": { "boat": { "type": "boat", "environment": "marcode" } } }
```

Keys are in `~/.marcode/sandboxes/credentials.json` (mode 0600), never in `config.json`. Changes count at once, without a reload.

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
