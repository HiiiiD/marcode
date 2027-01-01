const SCP_LIKE = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/;

/** An address another machine can clone `remote` from with a login for its host, free of this machine's keys and names. */
export function cloneUrl(remote: string): { ok: true; url: string } | { ok: false; reason: string } {
  const raw = remote.trim();
  const scheme = /^([a-z][a-z0-9+.-]*):\/\/(?:[^@/]*@)?([^/:]+)(?::\d+)?\/(.+)$/i.exec(raw);
  const scp = scheme || /^[A-Za-z]:[\\/]/.test(raw) ? null : SCP_LIKE.exec(raw);
  const [host, repo] = scheme ? [scheme[2], scheme[3]] : scp ? [scp[1], scp[2]] : [undefined, undefined];
  if (!host || !repo || scheme?.[1].toLowerCase() === 'file') { return { ok: false, reason: 'its origin is a folder on this computer' }; }
  // A name only this machine's SSH config knows.
  if (!host.includes('.')) { return { ok: false, reason: `its origin "${host}" is a name only this computer knows` }; }
  if (scheme?.[1].toLowerCase() === 'http') { return { ok: false, reason: 'its origin is not encrypted (http://)' }; }
  return { ok: true, url: `https://${host.toLowerCase()}/${repo}` };
}
