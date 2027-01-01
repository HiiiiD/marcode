import type { SandboxAct } from '../../protocol/messages';

export type SyncRow =
  | { kind: 'device'; deviceId: string; self: boolean; revoked: boolean; unfinishedRevoke?: boolean }
  | { kind: 'sandbox'; id: string; acts: SandboxAct[]; working?: boolean }
  | { kind: 'project'; path: string; choice: 'shared' | 'own' | 'linked' | 'none' };

export type SyncConfirm = { t: 'revoke'; deviceId: string } | { t: 'leave' } | { t: 'sandbox'; id: string; act: SandboxAct };

export type SyncKeyAction =
  | { t: 'move'; index: number }
  | { t: 'confirm'; what: SyncConfirm }
  | { t: 'revoke'; deviceId: string }
  | { t: 'sandbox'; id: string; act: SandboxAct }
  | { t: 'leave' | 'cancel' | 'close' | 'pair' | 'refresh' | 'accept-work' }
  | { t: 'project'; path: string; choice: 'shared' | 'own' };

export interface SyncKeyContext { rows: SyncRow[]; index: number; busy: boolean; confirming?: SyncConfirm }

/** The paired view's keys. `key` is the typed character for letters, else the key name. */
export function syncKey(key: string, ctx: SyncKeyContext): SyncKeyAction | undefined {
  if (ctx.confirming) {
    if (key === 'y') { return ctx.confirming; }
    if (key === 'n' || key === 'escape') { return { t: 'cancel' }; }
    return undefined;
  }
  if (key === 'escape') { return { t: 'close' }; }
  if (key === 'down') { return { t: 'move', index: Math.min(Math.max(0, ctx.rows.length - 1), ctx.index + 1) }; }
  if (key === 'up') { return { t: 'move', index: Math.max(0, ctx.index - 1) }; }
  if (ctx.busy) { return undefined; }
  const row = ctx.rows[ctx.index];
  switch (key) {
    case 'a': return { t: 'accept-work' };
    case 'p': return { t: 'pair' };
    case 'g': return { t: 'refresh' };
    case 'l': return { t: 'confirm', what: { t: 'leave' } };
    case 'r':
      if (row?.kind !== 'device' || row.self) { return undefined; }
      if (row.unfinishedRevoke) { return { t: 'revoke', deviceId: row.deviceId }; }
      return row.revoked ? undefined : { t: 'confirm', what: { t: 'revoke', deviceId: row.deviceId } };
    case 'd':
      return row?.kind === 'sandbox' && row.acts.includes('delete') ? { t: 'confirm', what: { t: 'sandbox', id: row.id, act: 'delete' } } : undefined;
    case 's':
    case 'k':
      if (row?.kind === 'sandbox') {
        const act = { t: 'sandbox' as const, id: row.id, act: key === 's' ? 'stop' as const : 'keep' as const };
        return !row.acts.includes(act.act) ? undefined : act.act === 'stop' && row.working ? { t: 'confirm', what: act } : act;
      }
      return row?.kind === 'project' && row.choice !== 'none' ? { t: 'project', path: row.path, choice: key === 's' ? 'shared' : 'own' } : undefined;
    default:
      return undefined;
  }
}
