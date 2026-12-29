import type { ProviderInfo, TranscriptItem } from '../../protocol/messages';
import type { ProgramMessage, ProgramProvider } from '../../protocol/program-api';
import { defaultPermissionMode } from '../../shared/permission-catalog';
import { modeRowsForProvider } from '../../shared/permission-modes';

export function programProviders(catalog: ProviderInfo[]): ProgramProvider[] {
  return catalog.map((p) => ({
    provider: p.id,
    name: p.displayName,
    models: p.models.map((m) => ({
      id: m.id,
      name: m.displayName ?? m.id,
      ...(m.effort ? { efforts: [...m.effort.levels], defaultEffort: m.effort.default } : {}),
    })),
    // `start` refuses bypass, so it is not on offer.
    modes: modeRowsForProvider(p.id, p.permissionModes)
      .filter((m) => m.value !== 'bypass')
      .map((m) => ({ id: m.value, name: m.label, description: m.description })),
    defaultMode: defaultPermissionMode(p.permissionModes),
  }));
}

export function programMessages(items: TranscriptItem[]): ProgramMessage[] {
  return items.flatMap((i): ProgramMessage[] => {
    if ((i.role !== 'user' && i.role !== 'assistant') || i.text.trim() === '') { return []; }
    return [{ from: i.role === 'user' ? 'user' : 'agent', text: i.text, at: new Date(i.ts).toISOString() }];
  });
}
