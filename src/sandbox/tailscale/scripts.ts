import { HEAD, q } from '../scripts';

/** Starts Tailscale in a sandbox, also after each start of the machine: what it knows is in `state`. */
const NETWORK = `#!/bin/bash
T="$HOME/.marcode/sandbox/ts"; S=/run/marcode-tailscale.sock
up() { sudo -n "$T/tailscale" --socket=$S version --daemon >/dev/null 2>&1; }
up && exit 0
sudo -n nohup setsid "$T/tailscaled" --state="$T/state" --socket=$S --tun=marcode0 >"$T/log" 2>&1 </dev/null &
for i in $(seq 100); do up && exit 0; sleep 0.2; done
echo "Tailscale did not start: $(tail -n 1 "$T/log")" >&2
exit 1
`;
const TS = 'sudo -n "$D/ts/tailscale" --socket=/run/marcode-tailscale.sock';
const STATUS = `${TS} status --json --peers=false`;

/** Prints Tailscale's status as JSON. */
export const installTailscale = (): string => `${HEAD}T="$D/ts"; mkdir -p "$T"
[ -c /dev/net/tun ] || fail 'It has no /dev/net/tun, which Tailscale needs.'
if [ ! -x "$T/tailscaled" ]; then
  case "$(uname -m)" in x86_64) A=amd64;; aarch64|arm64) A=arm64;; *) fail 'There is no Tailscale for this kind of machine.';; esac
  rm -rf "$T.new"; mkdir -p "$T.new"
  curl -fsSL --retry 3 --max-time 300 "https://pkgs.tailscale.com/stable/tailscale_latest_$A.tgz" | tar xz --strip-components 1 -C "$T.new" && [ -x "$T.new/tailscaled" ] || fail 'The sandbox could not download Tailscale.'
  cp "$T.new/tailscale" "$T.new/tailscaled" "$T/" && rm -rf "$T.new"
fi
printf %s ${q(NETWORK)} > "$D/network.sh"
bash "$D/network.sh" || exit 1
${STATUS}`;

/** Reads a key on its input, and needs none when it is on the network already. Prints the status. */
export const joinTailnet = ({ hostname, loginServer }: { hostname: string; loginServer?: string }): string => `${HEAD}IFS= read -r KEY
if ! ${STATUS} | grep -q '"BackendState": *"Running"'; then
  (umask 077; printf %s "$KEY" > "$D/ts/key")
  OUT="$(${TS} up --auth-key="file:$D/ts/key" --hostname=${q(hostname)} --shields-up --timeout=90s${loginServer ? ` --login-server=${q(loginServer)}` : ''} 2>&1)"; CODE=$?
  rm -f "$D/ts/key"
  [ $CODE = 0 ] || fail "It could not join your Tailscale network: $(echo "$OUT" | tail -n 1)"
fi
${STATUS}`;

/** Prints `open` when it gets through to `probe`, else `closed`. That says something only if the network works before and after. */
export const probeTailnet = ({ server, probe }: { server: string; probe: string }): string => {
  const reach = (): string => `curl -sS --max-time 20 -o /dev/null ${q(`${server}/v1/info`)} 2>/dev/null`;
  return `${HEAD}for i in 1 2 3 4 5; do ${reach()} && break; sleep 2; done
${reach()} || fail ${q(`The sandbox is on your Tailscale network but cannot reach your sync server (${server}). Its access rule has to allow that.`)}
if curl -s --max-time 10 -o /dev/null ${q(probe)} 2>/dev/null; then echo open; else echo closed; fi
${reach()} || fail 'The sandbox lost your sync server while it was checked.'`;
};
