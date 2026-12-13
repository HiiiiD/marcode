import * as path from 'node:path';

import type { EnvMapValue, ProviderInstanceConfig, ProviderInstanceKind } from './provider-instances';

/**
 * Only claude and codex have a config-dir `envMap` key whose directory holds
 * a `skills/` and `plugins/` subdirectory in the same shape as one another
 * (verified against both CLIs' own home-dir layouts). Used both to resolve
 * the account-setup wizard's copy-step source/target and to gate that step
 * to these two kinds — opencode's config layout isn't confirmed the same
 * way. See docs/superpowers/specs/2026-09-01-account-setup-wizard-design.md.
 */
export const CONFIG_DIR_ENV_KEY: Record<'claude' | 'codex', string> = {
  claude: 'CLAUDE_CONFIG_DIR',
  codex: 'CODEX_HOME',
};

/** The allowed `envMap` subprocess-var keys per kind — mirrors `package.json`'s `marcode.providerInstances` schema. */
export const ENV_MAP_KEYS: Record<ProviderInstanceKind, readonly string[]> = {
  claude: ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CONFIG_DIR'],
  codex: ['OPENAI_API_KEY', 'CODEX_HOME'],
  opencode: ['OPENCODE_CONFIG', 'OPENCODE_CONFIG_DIR', 'OPENCODE_CONFIG_CONTENT'],
  opencode2: ['OPENCODE2_HOME', 'OPENCODE_CONFIG', 'OPENCODE_CONFIG_DIR', 'OPENCODE_CONFIG_CONTENT'],
};

/**
 * The subset of each kind's `ENV_MAP_KEYS` that must stay `type: 'env'` —
 * a value the wizard never offers to store as `plain` in settings.json,
 * because it's a credential or (for `OPENCODE_CONFIG_CONTENT`) inline
 * config content that commonly embeds one. Every other key (base URLs,
 * config-dir/file paths) is a plain non-secret value and may be either.
 */
export const SECRET_ENV_MAP_KEYS: Record<ProviderInstanceKind, readonly string[]> = {
  claude: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'],
  codex: ['OPENAI_API_KEY'],
  opencode: ['OPENCODE_CONFIG_CONTENT'],
  opencode2: ['OPENCODE_CONFIG_CONTENT'],
};

/**
 * Which subdirectories the copy step carries over, per kind. Both share
 * `skills/`+`plugins/`; claude additionally has `commands/` (custom slash
 * commands under `~/.claude/commands`) with no codex equivalent — verified
 * against a real `~/.codex` layout, which has no `commands/` directory.
 */
export const CONFIG_COPY_SUBDIRS: Record<'claude' | 'codex', readonly string[]> = {
  claude: ['skills', 'plugins', 'commands'],
  codex: ['skills', 'plugins'],
};

/** Whether the copy-skills-and-plugins wizard step applies to this kind (see `CONFIG_DIR_ENV_KEY` doc). */
export function supportsSkillsCopy(kind: ProviderInstanceKind): kind is 'claude' | 'codex' {
  return kind === 'claude' || kind === 'codex';
}

/** `<home>/.claude` or `<home>/.codex` — the platform default when the main account never set a config-dir env var. */
export function defaultConfigDir(kind: 'claude' | 'codex', home: string): string {
  return path.join(home, kind === 'claude' ? '.claude' : '.codex');
}

/**
 * Resolves the *source* config dir to copy skills/plugins from: the main
 * account's own config-dir env var if it set one (non-empty), else the
 * platform default. Never the new instance's own env — that is resolved
 * directly from the OS var the wizard is about to write, by the caller.
 */
export function resolveSourceConfigDir(
  kind: 'claude' | 'codex', osEnv: NodeJS.ProcessEnv, home: string,
): string {
  const fromEnv = osEnv[CONFIG_DIR_ENV_KEY[kind]];
  return fromEnv !== undefined && fromEnv.trim() !== '' ? fromEnv : defaultConfigDir(kind, home);
}

/** True when `id` (trimmed) would collide with an existing instance id or a base kind id. Mirrors `validateProviderInstances`'s own collision rule. */
export function isDuplicateInstanceId(
  id: string, existing: readonly ProviderInstanceConfig[], baseIds: readonly string[],
): boolean {
  const trimmed = id.trim();
  return baseIds.includes(trimmed) || existing.some((cfg) => cfg.id === trimmed);
}

/** Builds a `ProviderInstanceConfig` from collected wizard answers, trimming `id`/`displayName` and omitting `envMap` when empty. */
export function buildProviderInstanceConfig(
  kind: ProviderInstanceKind, id: string, displayName: string, envMap: Record<string, EnvMapValue>,
): ProviderInstanceConfig {
  return {
    id: id.trim(),
    kind,
    displayName: displayName.trim(),
    ...(Object.keys(envMap).length > 0 ? { envMap } : {}),
  };
}
