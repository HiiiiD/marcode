import * as assert from 'assert';
import { screen } from '@testing-library/react';
import { ProviderStack } from '@/components/provider-stack';
import { catalog, layoutOf, snapshot, summary } from '../fixtures/protocol';
import { renderWithStore, resetHost, sendFromHost } from './harness';

const base = catalog()[0];
const providers = [
  { ...base, id: 'opencode', displayName: 'OpenCode', kind: 'opencode' as const },
  { ...base, id: 'opencode2', displayName: 'OpenCode 2', kind: 'opencode2' as const },
];

suite('provider marks', () => {
  setup(() => { resetHost(); });

  test('OpenCode and OpenCode 2 marks have distinct accessible names', () => {
    renderWithStore(<ProviderStack members={[
      { providerId: 'opencode', name: 'a', state: 'quiet' },
      { providerId: 'opencode2', name: 'b', state: 'quiet' },
    ]} />);
    sendFromHost({
      t: 'hydrate', sessions: [summary('a')], layout: layoutOf(['a']), snapshots: [snapshot('a')],
      catalog: providers, unavailable: [], usage: {},
    });
    assert.deepStrictEqual(screen.getAllByRole('img').map((el) => el.getAttribute('aria-label')), ['OpenCode', 'OpenCode 2']);
    assert.strictEqual(screen.getByRole('img', { name: 'OpenCode 2' }).textContent, '2');
    assert.strictEqual(screen.getByRole('img', { name: 'OpenCode' }).textContent, '');
  });
});
