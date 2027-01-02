import type { SandboxAct, SessionSummary, SyncSandboxView } from '../../protocol/messages';

const SOON_MS = 3 * 24 * 60 * 60_000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "5 Jan, 14:30" in local time: the hour matters on the last day. */
export function dayAndTime(at: number): string {
  const d = new Date(at);
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${d.getDate()} ${MONTHS[d.getMonth()]}, ${two(d.getHours())}:${two(d.getMinutes())}`;
}

const DOING: Record<SandboxAct, string> = { stop: 'Stopping the sandbox…', keep: 'Starting the sandbox, so that its files are kept longer…', delete: 'Deleting the sandbox…' };

const DOING_SHORT: Record<SandboxAct, string> = { stop: 'stopping…', keep: 'starting…', delete: 'deleting…' };

export interface SandboxNotice { text: string; state?: 'busy' | 'problem'; actions: Array<'take-over' | 'move-back' | 'keep'> }

/** What the pane of a handed-off session says about its sandbox, in place of where it runs. */
export function sandboxNotice({ remote }: Pick<SessionSummary, 'remote'>, now = Date.now()): SandboxNotice | undefined {
  const sandbox = remote?.handedOff ? remote.sandbox : undefined;
  if (!sandbox) { return undefined; }
  if (sandbox.error) { return { text: sandbox.error, state: 'problem', actions: sandbox.gone ? ['take-over'] : sandbox.doing ? [] : ['move-back'] }; }
  if (sandbox.doing) { return { text: DOING[sandbox.doing], state: 'busy', actions: [] }; }
  if (sandbox.gone) { return { text: 'Its sandbox is gone. Take the session over to go on here, without code that was only there.', actions: ['take-over'] }; }
  if (sandbox.elsewhere) { return { text: `${remote!.deviceName} is not running, and this computer cannot start it. Write to it from one that has ${remote!.deviceName} set up.`, actions: [] }; }
  if (sandbox.expiresAt !== undefined && sandbox.expiresAt - now < SOON_MS) {
    return { text: `${remote!.deviceName} may delete this sandbox from ${dayAndTime(sandbox.expiresAt)} on, with any code you have not moved back.`, state: 'problem', actions: ['move-back', 'keep'] };
  }
  return undefined;
}

/** `sandboxNotice` is then also why nothing can be sent, so that is not said twice. */
export const sandboxBlocks = ({ remote }: Pick<SessionSummary, 'remote'>): boolean =>
  remote?.handedOff === true && (remote.sandbox?.gone === true || remote.sandbox?.elsewhere === true || remote.sandbox?.doing === 'delete');

/** Whether its sandbox can be deleted from this computer. */
export const canDeleteSandbox = ({ remote }: Pick<SessionSummary, 'remote'>): boolean =>
  remote?.handedOff === true && remote.inSandbox === true && !remote.sandbox?.gone && !remote.sandbox?.elsewhere && remote.sandbox?.doing === undefined;

export const deleteSandboxText = (name: string, provider: string): string =>
  `Delete the sandbox of "${name}" on ${provider}? Code you have not moved back is lost. You can still read the conversation.`;
export const stopWorkingText = (name: string): string => `"${name}" is working there. Stop the sandbox in the middle of it?`;

const STATE: Record<SyncSandboxView['state'], string> = { preparing: 'being prepared', running: 'running', stopped: 'stopped', gone: 'gone', deleting: 'being deleted', unknown: '' };

export function sandboxLine(s: SyncSandboxView): { text: string; problem?: string; acts: SandboxAct[] } {
  if (s.doing) { return { text: `${s.provider} · ${DOING_SHORT[s.doing]}`, acts: [] }; }
  const text = s.state === 'unknown' ? s.provider : `${s.provider} · ${s.working ? 'working' : STATE[s.state]}${s.expiresAt !== undefined ? `, kept until ${dayAndTime(s.expiresAt)}` : ''}`;
  const acts: Record<SyncSandboxView['state'], SandboxAct[]> = { preparing: [], deleting: [], gone: ['delete'], running: ['stop', 'delete'], stopped: ['keep', 'delete'], unknown: ['delete'] };
  return { text, ...(s.problem ? { problem: s.problem } : {}), acts: acts[s.state] };
}
