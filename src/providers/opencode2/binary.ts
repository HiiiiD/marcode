import { extractVersion, localVersion, type ExecVersionFn } from '../update-check';

export function parseOpenCodeVersion(out: string): { major: number; version: string } | undefined {
  const version = extractVersion(out);
  if (!version) { return undefined; }
  return { major: Number(version.split('.')[0]), version };
}

export async function resolveOpenCode2Binary(
  binPath: string | undefined, execVersion?: ExecVersionFn,
): Promise<string | undefined> {
  if (binPath) { return binPath; }
  if (await localVersion('opencode2', ['--version'], execVersion)) { return 'opencode2'; }
  const v1Name = await localVersion('opencode', ['--version'], execVersion);
  const parsed = v1Name ? parseOpenCodeVersion(v1Name) : undefined;
  return parsed && parsed.major >= 2 ? 'opencode' : undefined;
}
