import type { RunResult, SandboxProvider, SandboxState } from './types';

export interface CheckOptions {
  report: (rule: string, problem?: string) => void;
  create: () => Promise<{ id: string; key: string; name: string }>;
  /** Ends the check after the step under way. */
  signal?: AbortSignal;
  pollMs?: number;
  waitMs?: number;
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const said = (r: RunResult): string => `exit ${r.exitCode}${r.stderr ? `, "${r.stderr.trim().slice(0, 200)}"` : ''}`;
const TOOLS = ['bash', 'git', 'curl', 'sudo'];

/**
 * Every rule of `docs/sandboxes.md` against one real machine. Stops at the first broken rule, since the later ones
 * build on it; the machine is then the caller's to delete. True when all hold.
 */
export async function checkProvider(provider: SandboxProvider, { report, create, signal, pollMs = 2000, waitMs = 5 * 60_000 }: CheckOptions): Promise<boolean> {
  let id: string | undefined;
  const rule = async (name: string, work: () => Promise<string | undefined>): Promise<void> => {
    signal?.throwIfAborted();
    let problem: string | undefined;
    try { problem = await work(); } catch (err) { problem = errorText(err); }
    signal?.throwIfAborted();
    report(name, problem);
    if (problem !== undefined) { throw new Broken(); }
  };
  const becomes = async (state: SandboxState): Promise<string | undefined> => {
    const deadline = Date.now() + waitMs;
    for (;;) {
      signal?.throwIfAborted();
      const now = (await provider.status(id!)).state;
      if (now === state) { return undefined; }
      if (Date.now() > deadline) { return `it is "${now}" after ${Math.round(waitMs / 1000)} seconds, not "${state}"`; }
      await new Promise((r) => setTimeout(r, pollMs));
    }
  };
  const run = (command: string, stdin?: string) => provider.run(id!, { command, ...(stdin === undefined ? {} : { stdin }), timeoutSeconds: 60 });
  const ok = async (command: string, want: (out: string) => boolean = () => true): Promise<string | undefined> => {
    const r = await run(command);
    return r.exitCode === 0 && want(r.stdout.trim()) ? undefined : `${said(r)}, output "${r.stdout.trim().slice(0, 200)}"`;
  };

  try {
    let stopSelf: string | undefined;
    await rule('describe says whose account it is', async () => {
      const facts = await provider.describe();
      stopSelf = facts.stopSelf;
      return facts.account ? undefined : 'the account is empty';
    });
    await rule('create makes a machine', async () => {
      const made = await create();
      id = made.id;
      signal?.throwIfAborted();
      const again = await provider.create({ key: made.key, name: made.name });
      return again.id === id ? undefined : `the same key made a second machine: ${id} and ${again.id}. Delete one by hand.`;
    });
    await rule('it starts', () => becomes('running'));
    await rule('a command gets its input, and its output and exit code come back apart', async () => {
      const r = await run('cat; echo problem >&2; exit 3', 'some input\n');
      return r.exitCode === 3 && r.stdout === 'some input\n' && r.stderr.trim() === 'problem' ? undefined : `${said(r)}, output "${r.stdout.slice(0, 200)}"`;
    });
    await rule('it is Linux with glibc, on x64 or arm64', () => ok('uname -sm; getconf GNU_LIBC_VERSION', (out) => /^Linux (x86_64|aarch64)\nglibc /.test(out)));
    await rule('commands run as a normal user with a home directory, who may use sudo', () => ok('test "$(id -u)" != 0 && test -w "$HOME" && sudo -n true'));
    await rule(`it has ${TOOLS.join(', ')}`, () => ok(`for t in ${TOOLS.join(' ')}; do command -v "$t" >/dev/null || { echo "$t is missing" >&2; exit 1; }; done`));
    await rule('it reaches the internet', () => ok('curl -fsSI --max-time 20 https://github.com >/dev/null'));
    await rule('stop stops it, and again is fine', async () => {
      const written = await ok('echo kept > "$HOME/marcode-check.txt"');
      if (written) { return written; }
      await provider.stop(id!);
      await provider.stop(id!);
      return becomes('stopped');
    });
    await rule('start brings it back with its files, and again is fine', async () => {
      await provider.start(id!);
      await provider.start(id!);
      return await becomes('running') ?? await ok('cat "$HOME/marcode-check.txt"', (out) => out === 'kept');
    });
    if (stopSelf !== undefined) {
      const command = stopSelf;
      await rule('it can stop itself', async () => {
        await run('c=$(cat); nohup setsid sh -c "$c" >/dev/null 2>&1 </dev/null &', `sleep 1; ${command}`);
        return becomes('stopped');
      });
    }
    await rule('delete deletes it, and again is fine', async () => {
      await provider.delete(id!);
      await provider.delete(id!);
      return becomes('gone');
    });
    return true;
  } catch (err) {
    if (!(err instanceof Broken)) { throw err; }
    return false;
  }
}

class Broken extends Error {}
