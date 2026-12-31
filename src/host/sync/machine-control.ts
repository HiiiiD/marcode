import { execFile } from 'node:child_process';
import { listenerStatus, type ListenerStatus } from '../../machine/listener';
import { readProgram } from '../../machine/program-record';

/** How the host turns "accept work" on: through the terminal program, the only thing that installs anything. */
export interface MachineControl {
  program(): Promise<string | undefined>;
  status(): Promise<ListenerStatus | undefined>;
  run(program: string, action: 'enable' | 'disable'): Promise<{ ok: boolean; error?: string }>;
}

const START_WAIT_MS = 5_000;

export function machineControl(home: string): MachineControl {
  const status = () => listenerStatus(home);
  return {
    status,
    program: async () => (await readProgram(home))?.path,
    run: async (program, action) => {
      const { ELECTRON_RUN_AS_NODE: _, ...env } = process.env;
      const result = await new Promise<{ ok: boolean; error?: string }>((resolve) => {
        execFile(program, ['machine', action], { env, timeout: 30_000, windowsHide: true }, (err, _out, stderr) => {
          resolve(err ? { ok: false, error: stderr.trim() || err.message } : { ok: true });
        });
      });
      // The login item starts the listener a moment later; the panel should not call that "not running".
      const end = Date.now() + START_WAIT_MS;
      while (result.ok && action === 'enable' && !await status() && Date.now() < end) { await new Promise((r) => setTimeout(r, 200)); }
      return result;
    },
  };
}
