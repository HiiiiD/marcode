import * as assert from 'assert';
import { createBackgroundWatch } from '../../providers/opencode2/background-watch';
import type { ControlFetch } from '../../providers/opencode2/control-server';

type Reply = 'busy' | 'idle' | 'error';

function fakeControl(replies: Reply[], opts: { down?: boolean } = {}) {
  const calls: { path: string; method?: string }[] = [];
  const api: ControlFetch = async (path, init) => {
    calls.push({ path, method: init?.method });
    if (init?.method === 'POST') { return { status: 200, json: async () => ({ data: { interrupted: true } }) }; }
    const r = replies.shift() ?? 'error';
    if (r === 'error') { return { status: 500, json: async () => ({}) }; }
    const time = r === 'busy' ? { created: 1, updated: 2, busy: 3, idle: 2 } : { created: 1, updated: 2, busy: 2, idle: 3 };
    return { status: 200, json: async () => ({ data: { time } }) };
  };
  let callCount = 0;
  let closes = 0;
  const control = {
    close: () => { closes += 1; },
    call: async <T>(work: (a: ControlFetch) => Promise<T | false>): Promise<T | false> => {
      callCount += 1;
      if (opts.down) { return false; }
      return work(api);
    },
  };
  return { control, calls, callCount: () => callCount, closes: () => closes };
}

const getCount = (calls: { method?: string }[]) => calls.filter((c) => c.method !== 'POST').length;

suite('createBackgroundWatch', () => {
  test('busy, busy, idle resolves idle after the third poll', async () => {
    const f = fakeControl(['busy', 'busy', 'idle', 'busy']);
    const watch = createBackgroundWatch(f.control, 1);
    const result = await watch.waitIdle('ses_c', new AbortController().signal);
    assert.strictEqual(result, 'idle');
    assert.strictEqual(getCount(f.calls), 3);
    assert.strictEqual(f.calls[0].path, '/api/session/ses_c');
    watch.dispose();
  });

  test('three unreadable replies in a row resolve unknown', async () => {
    const f = fakeControl(['error', 'error', 'error', 'idle']);
    const watch = createBackgroundWatch(f.control, 1);
    assert.strictEqual(await watch.waitIdle('ses_c', new AbortController().signal), 'unknown');
    assert.strictEqual(getCount(f.calls), 3);
    watch.dispose();
  });

  test('a readable reply resets the unreadable streak', async () => {
    const f = fakeControl(['error', 'error', 'busy', 'error', 'error', 'idle']);
    const watch = createBackgroundWatch(f.control, 1);
    assert.strictEqual(await watch.waitIdle('ses_c', new AbortController().signal), 'idle');
    watch.dispose();
  });

  test('a control server that cannot start reads as unknown, never idle', async () => {
    const f = fakeControl([], { down: true });
    const watch = createBackgroundWatch(f.control, 1);
    assert.strictEqual(await watch.waitIdle('ses_c', new AbortController().signal), 'unknown');
    assert.strictEqual(f.callCount(), 3);
    watch.dispose();
  });

  test('an aborted wait resolves unknown and stops polling', async () => {
    const f = fakeControl(Array<Reply>(50).fill('busy'));
    const watch = createBackgroundWatch(f.control, 5);
    const ctl = new AbortController();
    const pending = watch.waitIdle('ses_c', ctl.signal);
    await new Promise((r) => setTimeout(r, 12));
    ctl.abort();
    assert.strictEqual(await pending, 'unknown');
    const seen = getCount(f.calls);
    await new Promise((r) => setTimeout(r, 30));
    assert.strictEqual(getCount(f.calls), seen);
    watch.dispose();
  });

  test('dispose ends every open wait', async () => {
    const f = fakeControl(Array<Reply>(50).fill('busy'));
    const watch = createBackgroundWatch(f.control, 5);
    const pending = watch.waitIdle('ses_c', new AbortController().signal);
    watch.dispose();
    assert.strictEqual(await pending, 'unknown');
  });

  test('stop interrupts the session through the control server', async () => {
    const f = fakeControl([]);
    const watch = createBackgroundWatch(f.control, 1);
    await watch.stop('ses_c');
    assert.deepStrictEqual(f.calls, [{ path: '/api/session/ses_c/interrupt', method: 'POST' }]);
    watch.dispose();
  });

  test('closes the control session once the last pending wait settles', async () => {
    const f = fakeControl(['busy', 'idle', 'busy', 'busy', 'idle']);
    const watch = createBackgroundWatch(f.control, 1);
    const waits = [
      watch.waitIdle('ses_a', new AbortController().signal),
      watch.waitIdle('ses_b', new AbortController().signal),
    ];
    assert.strictEqual(await Promise.race(waits), 'idle');
    assert.strictEqual(f.closes(), 0);
    assert.deepStrictEqual(await Promise.all(waits), ['idle', 'idle']);
    assert.strictEqual(f.closes(), 1);
    watch.dispose();
  });

  test('a stop with no wait pending closes the control session after it', async () => {
    const f = fakeControl([]);
    const watch = createBackgroundWatch(f.control, 1);
    await watch.stop('ses_c');
    assert.strictEqual(f.closes(), 1);
    watch.dispose();
  });
});
