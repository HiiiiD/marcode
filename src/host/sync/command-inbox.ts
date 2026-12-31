import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { writeFileAtomic } from '../../shared/atomic-file';
import { COMMAND_TTL_MS, type CommandPayload, type CommandReplyPayload } from '../../sync/command-records';
import { readJson } from './remote-roster';

/** `expiresAt` is on this machine's clock; `seq` is the order the sender sent them in. */
export interface ReceivedCommand { from: string; seq: number; expiresAt: number; payload: CommandPayload }

const COMMANDS = 'commands';
const REPLIES = 'command-replies';
const fileOf = (root: string, kind: string, commandId: string): string => path.join(root, kind, `${encodeURIComponent(commandId)}.json`);

async function file(root: string, kind: string, commandId: string, value: unknown): Promise<void> {
  await fs.mkdir(path.join(root, kind), { recursive: true });
  await writeFileAtomic(fileOf(root, kind, commandId), JSON.stringify(value));
}

export function fileCommand(root: string, command: ReceivedCommand): Promise<void> {
  return file(root, COMMANDS, command.payload.commandId, command);
}

export function fileReply(root: string, from: string, payload: CommandReplyPayload): Promise<void> {
  return file(root, REPLIES, payload.commandId, { from, payload });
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
  return (await readAll<{ from: string; payload: CommandReplyPayload }>(root, REPLIES, 2 * COMMAND_TTL_MS)).filter((r) => r.payload !== undefined);
}

export const removeCommand = (root: string, commandId: string): Promise<void> => fs.rm(fileOf(root, COMMANDS, commandId), { force: true });
export const removeReply = (root: string, commandId: string): Promise<void> => fs.rm(fileOf(root, REPLIES, commandId), { force: true });
