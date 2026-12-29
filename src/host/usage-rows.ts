import type { UsageWindow } from '../protocol/messages';

/** Plan usage as agents and scripts read it: percentages and ISO times. */
export function usageRows(
  snapshot: Record<string, Pick<UsageWindow, 'id' | 'label' | 'usedPercent' | 'resetsAt'>[]>,
  names: Record<string, string>, provider?: string,
) {
  return Object.entries(snapshot)
    .filter(([id]) => provider === undefined || id === provider)
    .map(([id, windows]) => ({
      provider: id,
      ...(names[id] ? { name: names[id] } : {}),
      windows: windows.map((w) => ({
        id: w.id,
        label: w.label,
        usedPercent: Math.round(w.usedPercent),
        ...(w.resetsAt !== undefined ? { resetsAt: new Date(w.resetsAt).toISOString() } : {}),
      })),
    }));
}
