import type { SandboxLogin } from './types';

/** What runs in a new machine before Marcode is there, and what keeps Marcode running afterwards. All of it can run twice. */

export const q = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;
export const HEAD = `set -u
D="$HOME/.marcode/sandbox"
mkdir -p "$D"
fail() { echo "$1" >&2; exit 1; }
if [ -f "$D/env.sh" ]; then set -a; . "$D/env.sh"; set +a; fi
`;
export const MARCODE = '"$HOME/.marcode/bin/marcode"';
/** A command of the installed program, with the logins the user passes along. */
export const inside = (verb: string): string => `${HEAD}exec ${MARCODE} sandbox inside ${verb}`;

/** Reads `envFile(...)` on its input, so that no secret is on a command line. */
export const SAVE_ENV = `${HEAD}umask 077
cat > "$D/env.sh.new" && mv "$D/env.sh.new" "$D/env.sh"`;
export const envFile = (env: Record<string, string>): string => Object.entries(env).map(([name, value]) => `${name}=${q(value)}\n`).join('');

/** Everything only the user can put right, before anything is installed. */
export function checkScript({ login, server, clone, label }: { login?: SandboxLogin; server: string; clone: string; label: string }): string {
  const agents: Record<SandboxLogin, string> = {
    claude: `command -v claude >/dev/null || fail 'Claude Code is not installed in the sandbox.'
claude auth status --json 2>/dev/null | grep -Eq '"loggedIn": *true' || fail ${q(`Claude is not logged in there. Connect it at ${label}, or pass CLAUDE_CODE_OAUTH_TOKEN along.`)}`,
    codex: `command -v codex >/dev/null || fail 'Codex is not installed in the sandbox.'
if [ -n "\${OPENAI_API_KEY:-}" ] && ! codex login status >/dev/null 2>&1; then printf %s "$OPENAI_API_KEY" | codex login --with-api-key >/dev/null 2>&1; fi
codex login status >/dev/null 2>&1 || fail ${q(`Codex is not logged in there. Connect it at ${label}, or pass OPENAI_API_KEY along.`)}`,
    github: '',
  };
  const host = clone.split('/')[2];
  const help = host === 'github.com' ? `Connect GitHub at ${label}, or pass GITHUB_TOKEN along.` : `It has no login for ${host}, and Marcode can only pass one along for github.com.`;
  return `${HEAD}curl -sS --max-time 20 -o /dev/null ${q(`${server}/v1/info`)} 2>/dev/null || fail ${q(`The sandbox cannot reach your sync server (${server}).`)}
${login ? agents[login] : ''}
if [ -n "\${GITHUB_TOKEN:-}" ]; then
  git config --global credential.https://github.com.helper '!f() { . "$HOME/.marcode/sandbox/env.sh"; echo username=x-access-token; echo "password=$GITHUB_TOKEN"; }; f'
fi
export GIT_TERMINAL_PROMPT=0
readable() { git ls-remote ${q(clone)} HEAD >/dev/null 2>&1; }
readable || { command -v gh >/dev/null && gh auth setup-git >/dev/null 2>&1 && readable; } \\
  || fail ${q(`The sandbox cannot read ${clone}. ${help}`)}`;
}

/** `url`: a program of the user's choice, in place of the release this computer runs. */
export function installScript({ url, releases, version }: { url?: string; releases: string; version: string }): string {
  const download = (what: string, to: string): string => `curl -fsSL --retry 3 --max-time 540 -o ${to} ${what}`;
  const base = `${releases}/download/v${version}`;
  return `${HEAD}BIN="$HOME/.marcode/bin"; WANT=${q(url ?? version)}
mkdir -p "$BIN"
[ -x "$BIN/marcode" ] && [ "$(cat "$BIN/installed" 2>/dev/null)" = "$WANT" ] && exit 0
case "$(uname -m)" in x86_64) A=x64;; aarch64|arm64) A=arm64;; *) fail 'Marcode has no program for this kind of machine.';; esac
${url ? `${download(q(url), '"$BIN/new"')} || fail ${q(`The sandbox could not download ${url}.`)}`
    : `N="marcode-tui-linux-$A"
${download(`${q(base)}/"$N"`, '"$BIN/new"')} || fail ${q(`The sandbox could not download Marcode ${version}.`)}
${download(`${q(base)}/SHA256SUMS`, '"$BIN/sums"')} || fail ${q(`The sandbox could not download the checksums of Marcode ${version}.`)}
SUM="$(awk -v n="$N" '{ sub(/^\\*/, "", $2) } $2 == n { print $1 }' "$BIN/sums")"
[ -n "$SUM" ] && [ "$(sha256sum "$BIN/new" | cut -d' ' -f1)" = "$SUM" ] || fail 'The downloaded program is not the released one.'`}
chmod 755 "$BIN/new" && "$BIN/new" --version >/dev/null 2>&1 || fail 'The downloaded program does not run in the sandbox.'
mv "$BIN/new" "$BIN/marcode" && printf %s "$WANT" > "$BIN/installed"`;
}

/** Prints the checkout's folder. */
export function cloneScript({ url, name, email }: { url: string; name?: string; email?: string }): string {
  const repo = url.replace(/\/+$/, '').replace(/\.git$/, '').split('/').at(-1)!.replace(/[^A-Za-z0-9._-]/g, '-').replace(/^[.-]+/, '') || 'project';
  const identity = (key: string, value: string | undefined): string => (value ? `git config --global ${key} >/dev/null || git config --global ${key} ${q(value)}\n` : '');
  return `${HEAD}export GIT_TERMINAL_PROMPT=0
${identity('user.name', name)}${identity('user.email', email)}C="$HOME/projects/${repo}"
if ! git -C "$C" rev-parse --verify -q HEAD >/dev/null 2>&1; then
  rm -rf "$C"; mkdir -p "$HOME/projects"
  git clone -q ${q(url)} "$C" >/dev/null 2>"$D/clone.err" || fail "Cloning failed: $(tail -n 1 "$D/clone.err")"
fi
cd "$C" && pwd -P`;
}

const KEEPER = `#!/bin/bash
# Keeps Marcode reachable in this sandbox, and turns the machine off when that fails for an hour.
D="$HOME/.marcode/sandbox"
if [ -f "$D/env.sh" ]; then set -a; . "$D/env.sh"; set +a; fi
bad=
while :; do
  start=$(date +%s)
  if [ -f "$D/network.sh" ]; then bash "$D/network.sh"; fi
  ${MARCODE} machine serve
  code=$?
  now=$(date +%s)
  if [ "$code" = RESTART ] || [ $((now - start)) -ge 300 ]; then bad=; else bad=\${bad:-$start}; fi
  if [ -n "$bad" ] && [ $((now - bad)) -ge 3600 ] && [ -f "$D/stop.sh" ]; then bash "$D/stop.sh"; exit 1; fi
  [ "$code" = RESTART ] || sleep 5
done
`;

/** Starts the listener unless it runs. Marcode runs this after every start of the machine: a provider starts nothing by itself. */
export function bootScript({ stopSelf, restartCode, idleMinutes }: { stopSelf?: string; restartCode: number; idleMinutes: number }): string {
  return `${HEAD}printf %s ${q(KEEPER.replaceAll('RESTART', String(restartCode)))} > "$D/keeper.sh"
${stopSelf ? `printf '%s\\n' ${q(stopSelf)} > "$D/stop.sh"` : 'rm -f "$D/stop.sh"'}
echo ${Math.floor(idleMinutes)} > "$D/idle"
# One that is just about to stop itself sees that it is wanted.
touch "$D/woken"
CODE=0; if [ -f "$D/network.sh" ]; then bash "$D/network.sh" || CODE=1; fi
# -o: what the keeper starts outlives it and must not hold the lock.
nohup setsid flock -n -o "$D/keeper.lock" bash "$D/keeper.sh" >"$D/keeper.log" 2>&1 </dev/null &
exit $CODE`;
}
