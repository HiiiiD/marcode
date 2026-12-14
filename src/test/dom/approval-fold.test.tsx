import * as assert from 'assert';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MessageScrollerProvider } from '@/components/ui/message-scroller';
import { SubagentCard } from '@/components/subagent-card';
import { SubagentTranscript } from '@/components/subagent-transcript';
import type { SessionSnapshot, TranscriptItem } from '../../protocol/messages';
import { catalog, layoutOf, permission, snapshot, summary, tool } from '../fixtures/protocol';
import { renderApp, renderWithStore, resetHost, sendFromHost } from './harness';

type ToolItem = Extract<TranscriptItem, { role: 'tool' }>;

function hydrate(items: TranscriptItem[], over: Partial<SessionSnapshot> = {}) {
  sendFromHost({
    t: 'hydrate', sessions: [summary('a')], layout: layoutOf(['a']),
    snapshots: [snapshot('a', { items, ...over })],
    catalog: catalog(), unavailable: [], usage: {},
  });
}

const call = tool({ id: 'i1', toolId: 'call1' });
const decision = (over: Parameters<typeof permission>[0] = {}) =>
  permission({ id: 'p1', ts: 2, requestId: 'call1', tool: call.tool, state: 'allowed', ...over });
const rows = () => screen.queryAllByText('yarn test:unit').length;

function subagent(children: TranscriptItem[]): ToolItem {
  return {
    id: 't1', ts: 1000, role: 'tool', toolId: 'task1',
    tool: { kind: 'subagent', label: 'Task', action: 'spawn', agent: 'Explore' },
    state: 'ok', children,
  };
}

suite('Answered permissions fold into their tool row', () => {
  setup(() => { resetHost(); });

  test('an allowed call is one row with the allowed mark', () => {
    renderApp();
    hydrate([call, decision()]);
    assert.strictEqual(rows(), 1);
    assert.strictEqual(screen.getAllByLabelText('allowed').length, 1);
  });

  test('a denied call is one row with the denied mark and the reason in its details', async () => {
    renderApp();
    hydrate([{ ...call, state: 'error', output: { kind: 'text', text: 'rejected' } }, decision({ state: 'denied', reason: 'Denied by user' })]);
    assert.strictEqual(rows(), 1);
    assert.strictEqual(screen.getAllByLabelText('denied').length, 1);
    assert.strictEqual(screen.queryByText('Denied by user') === null, true);
    await userEvent.click(screen.getByText('yarn test:unit'));
    screen.getByText('Denied by user');
  });

  test('a decision with no tool row of its own keeps its row', () => {
    renderApp();
    hydrate([decision({ state: 'denied', reason: 'Denied by user' })]);
    assert.strictEqual(rows(), 1);
    assert.strictEqual(screen.getAllByLabelText('denied').length, 1);
  });

  test('a pending permission still asks with Deny and Allow, and the tool row carries no mark', () => {
    renderApp();
    const pending = decision({ state: 'pending' });
    hydrate([call, pending], { pending: [{ requestId: pending.requestId, tool: pending.tool }] });
    screen.getByRole('button', { name: 'Allow Bash' });
    screen.getByRole('button', { name: 'Deny Bash' });
    assert.strictEqual(screen.queryAllByLabelText('allowed').length, 0);
  });

  test('the same fold inside a subagent card', async () => {
    renderWithStore(<SubagentCard item={subagent([call, decision({ state: 'denied', reason: 'Denied by user' })])} sessionId="a" />);
    await userEvent.click(screen.getByRole('button', { expanded: false }));
    assert.strictEqual(rows(), 1);
    assert.strictEqual(screen.getAllByLabelText('denied').length, 1);
  });

  test('the same fold in a subagent transcript', () => {
    renderWithStore(
      <MessageScrollerProvider autoScroll defaultScrollPosition="end">
        <SubagentTranscript item={subagent([call, decision()])} sessionId="a" title="S" onBack={() => {}} />
      </MessageScrollerProvider>,
    );
    assert.strictEqual(rows(), 1);
    assert.strictEqual(within(document.body).getAllByLabelText('allowed').length, 1);
  });
});
