import { mkdirSync } from 'node:fs';
import * as path from 'node:path';
import { RemoteMemory } from '../../memory/remote-memory';
import { SyncState } from '../../sync/sync-state';
import { SessionMirror } from './session-mirror';

/**
 * The machine-wide sync stores under `<home>/sync/`. Writers (remote memory, the session mirror) are only
 * ever written by the engine that holds the lease; their DDL is idempotent, so opening them does no harm.
 */
export interface SyncStores {
  state: SyncState; mirror: SessionMirror; mirrorRoot: string;
  memory?: { reader: RemoteMemory; writer: RemoteMemory };
  close(): void;
}

export function openSync(home: string, withMemory: boolean): SyncStores | undefined {
  try {
    const dir = path.join(home, 'sync');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const state = new SyncState(path.join(dir, 'state.sqlite'));
    const mirrorRoot = path.join(dir, 'mirror');
    let memory: SyncStores['memory'];
    if (withMemory) {
      try {
        const file = path.join(dir, 'remote-memory.sqlite');
        memory = { writer: new RemoteMemory(file), reader: new RemoteMemory(file, { readOnly: true }) };
      } catch (err) {
        console.warn('[mar-code] sync: memory sync unavailable', err);
      }
    }
    return {
      state, mirror: new SessionMirror(mirrorRoot), mirrorRoot, memory,
      close: () => { memory?.reader.close(); memory?.writer.close(); state.close(); },
    };
  } catch (err) {
    console.warn('[mar-code] sync unavailable', err);
    return undefined;
  }
}
