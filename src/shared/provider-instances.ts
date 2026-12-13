/**
 * Extra named instances of an existing provider kind, configured via
 * `marcode.providerInstances`. Pure — no `vscode` import — so `extension.ts`'s
 * validation, env resolution and login-command choice are unit-testable
 * without a real workspace configuration. See
 * docs/superpowers/specs/2026-08-31-provider-instances-design.md.
 */

export type ProviderInstanceKind = 'claude' | 'codex' | 'opencode' | 'opencode2';

export const PROVIDER_INSTANCE_KINDS: readonly ProviderInstanceKind[] = ['claude', 'codex', 'opencode', 'opencode2'];

/**
 * One `envMap` value: either a literal, non-secret value (`plain`) written
 * straight into settings.json, or the name of an OS environment variable to
 * read the real value from at provider-construction time (`env`) — never a
 * secret itself. See `resolveEnvMap`.
 */
export type EnvMapValue =
  | { type: 'plain'; value: string }
  | { type: 'env'; value: string };

/** One entry of the `marcode.providerInstances` setting, once validated. */
export interface ProviderInstanceConfig {
  id: string;
  kind: ProviderInstanceKind;
  displayName: string;
  binPath?: string;
  envMap?: Record<string, EnvMapValue>;
  /** One or two characters (an emoji, a letter) drawn as the instance's mark; absent means the kind's own logo. */
  icon?: string;
  /** `#rrggbb`, the mark's colour. Only meaningful with `icon`. */
  color?: string;
}

export interface ProviderInstanceValidation {
  valid: ProviderInstanceConfig[];
  warnings: string[];
}

function isEnvMapValue(value: unknown): value is EnvMapValue {
  if (typeof value !== 'object' || value === null) { return false; }
  const { type, value: v } = value as Record<string, unknown>;
  return (type === 'plain' || type === 'env') && typeof v === 'string' && v !== '';
}

function isEnvMapRecord(value: unknown): value is Record<string, EnvMapValue> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) { return false; }
  return Object.values(value).every(isEnvMapValue);
}

/**
 * Parses and validates the raw `marcode.providerInstances` setting value.
 *
 * An entry is dropped (and a warning recorded, never thrown) when: it isn't
 * an object, `kind` isn't one of `PROVIDER_INSTANCE_KINDS`, `id` or
 * `displayName` aren't non-empty strings, `id` collides with a base kind id
 * (`baseIds` — the ids already registered from `marcode.enabledProviders`),
 * or `id` repeats an earlier valid entry's id in this same array. Mirrors
 * `enabledProviderIds()`'s existing unknown-id posture in `extension.ts`.
 */
export function validateProviderInstances(
  configured: unknown,
  baseIds: readonly string[],
): ProviderInstanceValidation {
  const valid: ProviderInstanceConfig[] = [];
  const warnings: string[] = [];
  if (!Array.isArray(configured)) {
    if (configured !== undefined) {
      warnings.push('marcode.providerInstances is not an array; ignoring it.');
    }
    return { valid, warnings };
  }
  const seenIds = new Set<string>(baseIds);
  for (const [index, entry] of configured.entries()) {
    if (typeof entry !== 'object' || entry === null) {
      warnings.push(`marcode.providerInstances[${index}] is not an object; skipping it.`);
      continue;
    }
    const record = entry as Record<string, unknown>;
    const id = typeof record.id === 'string' ? record.id.trim() : '';
    const kind = record.kind;
    const displayName = typeof record.displayName === 'string' ? record.displayName.trim() : '';
    if (id === '') {
      warnings.push(`marcode.providerInstances[${index}] has no id; skipping it.`);
      continue;
    }
    if (typeof kind !== 'string' || !PROVIDER_INSTANCE_KINDS.includes(kind as ProviderInstanceKind)) {
      warnings.push(
        `marcode.providerInstances[${index}] ("${id}") has an unknown kind ${JSON.stringify(kind)}; skipping it.`,
      );
      continue;
    }
    if (displayName === '') {
      warnings.push(`marcode.providerInstances[${index}] ("${id}") has no displayName; skipping it.`);
      continue;
    }
    if (seenIds.has(id)) {
      warnings.push(
        `marcode.providerInstances[${index}]: id "${id}" collides with an existing provider id; skipping it.`,
      );
      continue;
    }
    const binPath = typeof record.binPath === 'string' && record.binPath.trim() !== ''
      ? record.binPath.trim() : undefined;
    const envMap = isEnvMapRecord(record.envMap) ? record.envMap : undefined;
    if (record.envMap !== undefined && envMap === undefined) {
      warnings.push(
        `marcode.providerInstances[${index}] ("${id}") has a malformed envMap; dropping the entry.`,
      );
      continue;
    }
    const icon = typeof record.icon === 'string' ? record.icon.trim() : undefined;
    const iconOk = icon !== undefined && icon !== '' && Array.from(icon).length <= 2;
    if (record.icon !== undefined && !iconOk) {
      warnings.push(`marcode.providerInstances[${index}] ("${id}") has an icon that is not one or two characters; ignoring it.`);
    }
    const color = typeof record.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(record.color.trim()) ? record.color.trim() : undefined;
    if (record.color !== undefined && color === undefined) {
      warnings.push(`marcode.providerInstances[${index}] ("${id}") has a color that is not #rrggbb; ignoring it.`);
    }
    seenIds.add(id);
    valid.push({
      id, kind: kind as ProviderInstanceKind, displayName,
      ...(binPath ? { binPath } : {}), ...(envMap ? { envMap } : {}),
      ...(iconOk ? { icon } : {}), ...(iconOk && color ? { color } : {}),
    });
  }
  return { valid, warnings };
}

/**
 * Resolves an instance's `envMap` against the real OS environment into
 * concrete values. A `plain` entry resolves to its literal `value`,
 * unconditionally. An `env` entry reads `osEnv[value]`; when that OS
 * variable is unset it is simply omitted — not a config-time error, it
 * surfaces later as a normal auth failure.
 */
export function resolveEnvMap(
  envMap: Record<string, EnvMapValue> | undefined,
  osEnv: NodeJS.ProcessEnv,
): Record<string, string> {
  const resolved: Record<string, string> = {};
  for (const [subprocessVar, entry] of Object.entries(envMap ?? {})) {
    if (entry.type === 'plain') {
      resolved[subprocessVar] = entry.value;
      continue;
    }
    const value = osEnv[entry.value];
    if (value !== undefined) { resolved[subprocessVar] = value; }
  }
  return resolved;
}

export type LoginKind = 'oauth' | 'none';

/** Env vars whose presence means a claude instance is key/token-authenticated, not OAuth. */
const CLAUDE_KEY_VARS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'];

/**
 * Whether an instance offers a terminal login flow at all.
 *
 * Claude: an API-key/auth-token instance has no login flow — a terminal
 * running `claude auth login` would write an OAuth session nobody reads and
 * would not fix the actual problem (a bad OS env var). Codex: always offers
 * one — even an `OPENAI_API_KEY` instance still has to persist that key into
 * its `CODEX_HOME/auth.json` via a login command, just a different one (see
 * `codexLoginCommand`). OpenCode: never offers one (matches today — no login
 * command exists for it). See the design doc's "Login and auth-failure UX"
 * section.
 */
export function computeLoginKind(
  kind: ProviderInstanceKind, resolvedEnv: Record<string, string>,
): LoginKind {
  if (kind === 'opencode') { return 'none'; }
  if (kind === 'claude' && CLAUDE_KEY_VARS.some((v) => resolvedEnv[v] !== undefined)) { return 'none'; }
  return 'oauth';
}

/** The terminal command that signs a claude instance in, given its resolved binPath. */
export function claudeLoginCommand(binPath: string | undefined): string {
  return `${binPath ?? 'claude'} auth login`;
}

/**
 * The terminal command that signs a codex instance in. When the instance's
 * resolved env carries `OPENAI_API_KEY`, the key is piped into
 * `codex login --with-api-key` so it lands in this instance's own
 * `CODEX_HOME/auth.json` — plain `codex login` would open a browser OAuth
 * flow instead and ignore the key entirely.
 */
export function codexLoginCommand(binPath: string | undefined, resolvedEnv: Record<string, string>): string {
  const bin = binPath ?? 'codex';
  return resolvedEnv.OPENAI_API_KEY !== undefined
    ? `printenv OPENAI_API_KEY | ${bin} login --with-api-key`
    : `${bin} login`;
}
