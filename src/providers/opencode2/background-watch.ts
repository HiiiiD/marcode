import type { BackgroundWatch } from '../acp/acp-run';
import { interruptSession, sessionBusy } from './control-api';
import type { ControlSession } from './control-server';

const MAX_UNREADABLE = 3;

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) { resolve(); return; }
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

/**
 * Reads a session's busy/idle off the shared database through the control server, polled only while asked.
 * The control server is closed whenever nothing is using it, so it never outlives a wait or a stop.
 */
export function createBackgroundWatch(control: Pick<ControlSession, 'call' | 'close'>, pollMs = 1000): BackgroundWatch {
  const life = new AbortController();
  let inUse = 0;
  const using = async <T>(work: () => Promise<T>): Promise<T> => {
    inUse += 1;
    try {
      return await work();
    } finally {
      inUse -= 1;
      if (inUse === 0) { control.close(); }
    }
  };

  return {
    waitIdle: (agentSessionId, signal) => using(async () => {
      const stop = AbortSignal.any([signal, life.signal]);
      let unreadable = 0;
      while (unreadable < MAX_UNREADABLE) {
        await sleep(pollMs, stop);
        if (stop.aborted) { return 'unknown'; }
        // Wrapped: `call` answers a server that cannot start with `false`, which must not read as idle.
        const reply = await control.call(async (api) => ({ busy: await sessionBusy(api, agentSessionId) }))
          .catch(() => false as const);
        if (stop.aborted) { return 'unknown'; }
        const busy = reply === false ? undefined : reply.busy;
        if (busy === false) { return 'idle'; }
        unreadable = busy === undefined ? unreadable + 1 : 0;
      }
      return 'unknown' as const;
    }),
    async stop(agentSessionId) {
      if (life.signal.aborted) { return; }
      await using(() => control.call((api) => interruptSession(api, agentSessionId)).catch(() => false));
    },
    dispose() { life.abort(); },
  };
}
