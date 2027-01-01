import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { writeFileAtomic } from '../../shared/atomic-file';
import { COMMAND_TTL_MS, type CommandPayload, type CommandReplyPayload } from '../../sync/command-records';
import { messageFile, readJson, removeFrom } from './remote-roster';

/** `expiresAt` is on this machine's clock; `seq` is the order the sender sent them in. */
export interface ReceivedCommand { from: string; seq: number; expiresAt: number; payload: CommandPayload }

const COMMANDS = 'commands';
const REPLIES = 'command-replies';
const REPLY_DIRS = { trusted: REPLIES, sandbox: 'command-replies-sandbox' };
const commandFile = (root: string, commandId: string): string => path.join(root, COMMANDS, `${encodeURIComponent(commandId)}.json`);

export function fileCommand(root: string, command: ReceivedCommand): Promise<void> {
  return writeFileAtomic(commandFile(root, command.payload.commandId), JSON.stringify(command));
}

export function fileReply(root: string, from: string, payload: CommandReplyPayload, restricted = false): Promise<void> {
  return writeFileAtomic(messageFile(root, REPLY_DIRS, from, payload.commandId, restricted), JSON.stringify({ from, payload }));
}

/** Files older than `keepMs` go: nobody is left to act on them. */
async function readAll<T>(root: string, kind: string, keepMs: number): Promise<T[]> {
  const dir = path.join(root, kind);
  const out: T[] = [];
  for (const name of await fs.readdir(dir).catch(() => [] as string[])) {
    if (!name.endsWith('.json')) { continue; }
    const at = path.join(dir, name);
    const written = await fs.stat(at).then((s) => s.mtimeMs, () => undefined);
    if (written === undefined) { continue; }
    if (Date.now() - written > keepMs) { await fs.rm(at, { force: true }).catch(() => { /* next read */ }); continue; }
    const value = await readJson<T>(at);
    if (value) { out.push(value); }
  }
  return out;
}

/** In the order each device sent them. Kept past their expiry, so an expired one can still be answered. */
export async function readCommands(root: string): Promise<ReceivedCommand[]> {
  return (await readAll<ReceivedCommand>(root, COMMANDS, 2 * COMMAND_TTL_MS))
    .filter((c) => c.payload !== undefined).sort((a, b) => a.from.localeCompare(b.from) || a.seq - b.seq);
}

export async function readReplies(root: string): Promise<Array<{ from: string; payload: CommandReplyPayload }>> {
  const all = await Promise.all(Object.values(REPLY_DIRS).map((dir) => readAll<{ from: string; payload: CommandReplyPayload }>(root, dir, 2 * COMMAND_TTL_MS)));
  return all.flat().filter((r) => r.payload !== undefined);
}

export const removeCommand = (root: string, from: string, commandId: string): Promise<void> => removeFrom(commandFile(root, commandId), from);
export async function removeReply(root: string, from: string, commandId: string): Promise<void> {
  for (const restricted of [true, false]) { await removeFrom(messageFile(root, REPLY_DIRS, from, commandId, restricted), from); }
}
