import * as fs from 'node:fs/promises';
import * as path from 'node:path';

/** What lets this computer put sandboxes on the user's Tailscale network. Only single-use keys made with it ever leave this computer. */
export interface TailscaleSettings {
  clientSecret: string;
  /** For a control server that is not Tailscale's own. */
  api?: string;
  loginServer?: string;
}

const fileOf = (home: string): string => path.join(home, 'sandboxes', 'tailscale.json');

export async function readTailscale(home: string): Promise<TailscaleSettings | undefined> {
  let text: string;
  try { text = await fs.readFile(fileOf(home), 'utf8'); } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') { return undefined; }
    throw new Error(`${fileOf(home)} cannot be read: ${(err as NodeJS.ErrnoException).code}`);
  }
  try {
    const parsed = JSON.parse(text) as Partial<TailscaleSettings>;
    if (typeof parsed.clientSecret === 'string' && parsed.clientSecret) { return parsed as TailscaleSettings; }
  } catch { /* said below: a JSON parser quotes what it stumbled over, which here is a secret */ }
  throw new Error(`${fileOf(home)} is not valid. Run \`marcode sandbox tailscale\` again.`);
}

export async function saveTailscale(home: string, settings: TailscaleSettings): Promise<void> {
  const file = fileOf(home);
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
  await fs.chmod(tmp, 0o600).catch(() => { /* not supported on this filesystem */ });
  await fs.rename(tmp, file);
}

export const removeTailscale = (home: string): Promise<void> => fs.rm(fileOf(home), { force: true });
