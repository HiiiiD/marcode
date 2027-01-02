import * as assert from 'node:assert';
import { suite, teardown, test } from 'mocha';
import type { HostToWebview, TranscriptItem } from '../../protocol/messages';
import type { FakeProvider } from '../../providers/fake/fake-provider';
import { cleanUpHosts, type Machine, twoHosts, until } from '../fixtures/two-hosts';

teardown(cleanUpHosts);

/** The transcript of one session as a pane that got these messages has it. */
function pane(sent: HostToWebview[], id: string): string[] {
  let items: TranscriptItem[] = [];
  for (const m of sent) {
    if (m.t === 'session-snapshot' && m.session.id === id) { items = [...m.session.items]; }
    if (m.t !== 'session-patch' || m.id !== id) { continue; }
    const { patch } = m;
    if (patch.op === 'append') { items.push(patch.item); }
    if (patch.op === 'replace') { items = items.map((i) => (i.id === patch.item.id ? patch.item : i)); }
  }
  return items.map((i) => ('text' in i ? `${i.role}:${i.text}` : i.role));
}
const runOf = (m: Machine) => (m.host.providers.get('fake') as FakeProvider).runs.at(-1)!;

suite('live text between two machines (end to end)', function () {
  this.timeout(60_000);

  test('an answer shows while it is written, in the middle of it too, and is whole at the end', async () => {
    const { desk, laptop } = await twoHosts();
    const { sent } = laptop;
    const session = await desk.host.manager.create('fake', desk.repo);
    const id = session.state.id;
    session.send('tell me');
    await until('listed', () => laptop.row(id)?.remote?.online === true);
    await laptop.host.manager.setVisible([id]);
    // The fake answers "ok" by itself; what counts is the turn after it.
    await until('the first answer is there', () => pane(sent, id).includes('assistant:ok') && laptop.row(id)?.status === 'idle');
    const answers = () => pane(sent, id).filter((t) => t.startsWith('assistant:') && t !== 'assistant:ok').map((t) => t.slice('assistant:'.length));

    const run = runOf(desk);
    run.emit({ kind: 'turn-start' });
    const words = Array.from({ length: 60 }, (_, i) => `w${i} `);
    let most = 0;
    let second: string[] = [];
    let written = '';
    for (const word of words) {
      run.emit({ kind: 'text', delta: word });
      written += word;
      await new Promise((r) => setTimeout(r, 100));
      const now = answers()[0] ?? '';
      assert.ok(written.startsWith(now), `${now} is not how it starts`);
      assert.ok(now.length >= most, 'text went back');
      most = now.length;
      if (word === words[40]) { second = (await (await laptop.host.manager.open(id)).snapshot()).items.map((i) => ('text' in i ? i.text : '')); }
    }
    assert.ok(new Set(sent.flatMap((m) => (m.t === 'session-patch' && m.id === id && m.patch.op !== 'delta' && m.patch.item.role === 'assistant' ? [m.patch.item.text] : []))).size > 8, 'it came in a few big steps');
    assert.ok((second.at(-1) ?? '').length > 30, `a client that comes now is given what is written so far: ${second.join('|')}`);
    run.emit({ kind: 'turn-end', reason: 'done' });
    await until('whole', () => answers()[0] === written);
    assert.strictEqual(answers().length, 1);
  });

  test('an answer straight after a message and a tool call shows too, before the turn ends', async () => {
    const { desk, laptop } = await twoHosts();
    const { sent } = laptop;
    const session = await desk.host.manager.create('fake', desk.repo);
    const id = session.state.id;
    session.send('tell me');
    await until('listed', () => laptop.row(id)?.remote?.online === true);
    await laptop.host.manager.setVisible([id]);
    await until('the first answer is there', () => pane(sent, id).includes('assistant:ok') && laptop.row(id)?.status === 'idle');

    session.send('again');
    const run = runOf(desk);
    run.emit({ kind: 'turn-start' });
    run.emit({ kind: 'tool-start', id: 't1', tool: { kind: 'other', name: 'Look', input: {} } as never });
    run.emit({ kind: 'tool-end', id: 't1', ok: true, output: { kind: 'text', text: 'done' } as never });
    const seen = new Set<string>();
    for (let i = 0; i < 60; i++) {
      run.emit({ kind: 'text', delta: `w${i} ` });
      await new Promise((r) => setTimeout(r, 100));
      const last = pane(sent, id).at(-1) ?? '';
      if (last.startsWith('assistant:w0')) { seen.add(last); }
    }
    assert.ok(seen.size > 8, `it showed in ${seen.size} steps: ${pane(sent, id).join('|').slice(0, 200)}`);
    run.emit({ kind: 'turn-end', reason: 'done' });
    await until('whole', () => (pane(sent, id).at(-1) ?? '').endsWith('w59 '));
    const all = pane(sent, id);
    assert.deepStrictEqual([all.filter((t) => t.startsWith('assistant:w')).length, all.filter((t) => t === 'tool').length, all.filter((t) => t === 'user:again').length], [1, 1, 1]);
  });

  test('other busy sessions do not hold it back', async () => {
    const { desk, laptop } = await twoHosts();
    const { sent } = laptop;
    const session = await desk.host.manager.create('fake', desk.repo);
    const id = session.state.id;
    session.send('tell me');
    await until('listed', () => laptop.row(id)?.remote?.online === true);
    await laptop.host.manager.setVisible([id]);
    await until('the first answer is there', () => pane(sent, id).includes('assistant:ok') && laptop.row(id)?.status === 'idle');
    const busy = setInterval(() => { desk.host.manager.changed(); }, 50);
    try {
      // A save that was due already is out of the way by then.
      await new Promise((r) => setTimeout(r, 1_000));
      const run = runOf(desk);
      run.emit({ kind: 'turn-start' });
      run.emit({ kind: 'tool-start', id: 't1', tool: { kind: 'other', name: 'Look', input: {} } as never });
      await until('the answer shows', async () => { run.emit({ kind: 'text', delta: 'w ' }); await new Promise((r) => setTimeout(r, 50)); return pane(sent, id).some((t) => t.startsWith('assistant:w w w w')); }, 8_000);
    } finally { clearInterval(busy); }
  });
});
