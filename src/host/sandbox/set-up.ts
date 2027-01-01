import type { SandboxConfig } from '../../sandbox/config';
import { checkScript, cloneScript, envFile, inside, installScript, SAVE_ENV } from '../../sandbox/scripts';
import type { RunRequest, SandboxLogin, SandboxProvider } from '../../sandbox/types';
import { boot } from './boot';
import type { InsideAsks, InsideVerb } from './inside';

const TRIES = 3;
const LONG_S = 600;
/** One that fails later than this ran into its own end, and would again. */
const HICCUP_MS = 30_000;

export interface SetUpDeps {
  provider: SandboxProvider; id: string; config: SandboxConfig; label: string; env: Record<string, string>; stopSelf?: string;
  step(text: string): void;
  signal: AbortSignal;
  retryMs?: number;
  /** Gets it to a sync server that only the user's Tailscale network has. Before anything secret of Marcode's is in it. */
  network?(run: (request: RunRequest) => Promise<string>): Promise<void>;
}
export interface SetUpPlan {
  login?: SandboxLogin; agent: string; server: string; projectId: string; sessionId: string;
  clone: { url: string; name?: string; email?: string };
  program: { url?: string; releases: string; version: string };
  /** A pairing code made only once it is needed: it is good for some minutes. */
  code(): Promise<string>;
}

/** Runs things in a sandbox. Whatever is run here can be run again. */
export class InSandbox {
  constructor(private readonly deps: Pick<SetUpDeps, 'provider' | 'id' | 'retryMs'> & { signal?: AbortSignal; hiccupMs?: number }) {}

  /** Its output, or an error with what it said last. */
  async run(request: RunRequest): Promise<string> {
    for (let n = 1; ; n++) {
      this.deps.signal?.throwIfAborted();
      const started = Date.now();
      try {
        const r = await this.orAborted(this.deps.provider.run(this.deps.id, request));
        if (r.exitCode !== 0) { throw new Said(r.stderr.trim().split('\n').at(-1) || `A command in the sandbox failed (${r.exitCode}).`); }
        return r.stdout;
      } catch (err) {
        if (err instanceof Said || this.deps.signal?.aborted || n === TRIES || Date.now() - started > (this.deps.hiccupMs ?? HICCUP_MS)) { throw err; }
        await new Promise((r) => setTimeout(r, this.deps.retryMs ?? 2000));
      }
    }
  }

  /** Nobody waits for a download to end that was called off. */
  private async orAborted<T>(work: Promise<T>): Promise<T> {
    const { signal } = this.deps;
    if (!signal) { return work; }
    let stop = (): void => {};
    const aborted = new Promise<never>((_, reject) => { stop = () => { reject(signal.reason as Error); }; signal.addEventListener('abort', stop, { once: true }); });
    try { return await Promise.race([work, aborted]); } finally { signal.removeEventListener('abort', stop); }
  }

  async ask<V extends InsideVerb>(verb: V, ask: InsideAsks[V]['ask'], timeoutSeconds = 120): Promise<InsideAsks[V]['answer']> {
    const out = await this.run({ command: inside(verb), stdin: JSON.stringify(ask), timeoutSeconds });
    const answer = JSON.parse(out.trim().split('\n').at(-1) || '{}') as { ok?: boolean; value?: InsideAsks[V]['answer']; error?: string };
    if (!answer.ok) { throw new Said(answer.error ?? 'Marcode in the sandbox did not answer.'); }
    return answer.value!;
  }
}
/** The sandbox itself said no; asking again changes nothing. */
class Said extends Error {}

/** From a bare machine to one that can take the session: the logins first, since only the user can add one that is missing. */
export async function setUp(deps: SetUpDeps, plan: SetUpPlan, joined: (device: { deviceId: string; root: string }) => Promise<void>): Promise<void> {
  const box = new InSandbox(deps);
  if (deps.network) { deps.step('connecting it to your Tailscale network'); await deps.network((request) => box.run(request)); }
  deps.step('checking its logins');
  if (Object.keys(deps.env).length > 0) { await box.run({ command: SAVE_ENV, stdin: envFile(deps.env) }); }
  await box.run({ command: checkScript({ login: plan.login, server: plan.server, clone: plan.clone.url, label: deps.label }), timeoutSeconds: 180 });
  deps.step('installing Marcode');
  await box.run({ command: installScript(plan.program), timeoutSeconds: LONG_S });
  deps.step('cloning the repository');
  const root = (await box.run({ command: cloneScript(plan.clone), timeoutSeconds: LONG_S })).trim();
  deps.step('connecting it');
  const { deviceId } = await box.ask('join', { server: plan.server, code: await plan.code(), name: deps.label, provider: plan.agent, projectId: plan.projectId, root });
  await joined({ deviceId, root });
  await box.ask('prepare', { provider: plan.agent, root }, 300);
  await box.run({ command: boot(deps, deps.config) });
  deps.step('waiting for it to sync');
  const deadline = Date.now() + LONG_S * 1000;
  while (!(await box.ask('ready', { sessionId: plan.sessionId })).ready) {
    if (Date.now() > deadline) { throw new Error('The sandbox did not finish its first sync in time.'); }
    await new Promise((r) => setTimeout(r, deps.retryMs ?? 2000));
  }
}
