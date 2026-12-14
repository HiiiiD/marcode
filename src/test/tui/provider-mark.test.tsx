import { afterEach, expect, test } from 'bun:test';
import { ProviderMark } from '../../tui/ui/provider-mark';
import { catalog } from '../fixtures/protocol';
import { hydrateMsg, mount, type Mounted } from './harness';

let m: Mounted | undefined;
afterEach(() => { m?.destroy(); m = undefined; });

const base = catalog()[0];
const providers = [
  { ...base, id: 'opencode', kind: 'opencode' as const },
  { ...base, id: 'opencode2', kind: 'opencode2' as const },
];

test('OpenCode 2 draws the OpenCode glyph followed by 2', async () => {
  m = await mount(<box flexDirection="column"><ProviderMark providerId="opencode" /><ProviderMark providerId="opencode2" /></box>);
  await m.fromHost(hydrateMsg({ catalog: providers }));
  const lines = m.frame().split('\n').map((l) => l.trim()).filter((l) => l !== '');
  expect(lines[0]).toBe('▣');
  expect(lines[1]).toBe('▣2');
});
