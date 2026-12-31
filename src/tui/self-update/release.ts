import { isOlderBuild } from '../../daemon-client/version-policy';

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

const SHORT_MS = 15_000;
const DOWNLOAD_MS = 15 * 60_000;

/** The names `publish.yml` gives the binaries. */
export const assetName = (platform: string, arch: string): string =>
  `marcode-tui-${platform}-${arch}${platform === 'win32' ? '.exe' : ''}`;

/** The latest release's version, read off the redirect so no API rate limit applies. */
export async function latestVersion(base: string, fetchFn: FetchFn): Promise<string> {
  const res = await fetchFn(`${base}/latest`, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(SHORT_MS) });
  const version = /\/tag\/v(\d+\.\d+\.\d+)$/.exec(res.headers.get('location') ?? '')?.[1];
  if (!version) { throw new Error(`could not read the latest version (HTTP ${res.status})`); }
  return version;
}

export async function expectedHash(base: string, version: string, asset: string, fetchFn: FetchFn): Promise<string> {
  const res = await fetchFn(`${base}/download/v${version}/SHA256SUMS`, { signal: AbortSignal.timeout(SHORT_MS) });
  if (!res.ok) { throw new Error(`could not download SHA256SUMS (HTTP ${res.status})`); }
  for (const line of (await res.text()).split('\n')) {
    const [hash, name] = line.trim().split(/\s+\*?/);
    if (name === asset && /^[0-9a-f]{64}$/.test(hash)) { return hash; }
  }
  throw new Error(`the release has no ${asset}`);
}

export async function openDownload(
  base: string, version: string, asset: string, fetchFn: FetchFn,
): Promise<AsyncIterable<Uint8Array>> {
  const res = await fetchFn(`${base}/download/v${version}/${asset}`, { signal: AbortSignal.timeout(DOWNLOAD_MS) });
  if (!res.ok || !res.body) { throw new Error(`could not download ${asset} (HTTP ${res.status})`); }
  return res.body as unknown as AsyncIterable<Uint8Array>;
}

export const isNewerRelease = (latest: string, mine: string): boolean => isOlderBuild(mine, latest);
