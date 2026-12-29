import * as assert from 'node:assert';
import { suite, test } from 'mocha';
import type { AgentSession } from '../../host/agent-session';
import { openOwned } from '../../host/open-owned';

const session = {} as AgentSession;

function host(over: { live?: boolean; foreign?: boolean[]; open?: () => Promise<AgentSession> }) {
  const answers = [...(over.foreign ?? [])];
  let opened = 0;
  return {
    opened: () => opened,
    whenHidden: async () => {},
    get: () => (over.live ? session : undefined),
    isForeign: () => (answers.length > 1 ? answers.shift()! : answers[0] ?? false),
    open: () => { opened++; return over.open ? over.open() : Promise.resolve(session); },
  };
}

suite('openOwned', () => {
  test('a live session of this host is returned as it is', async () => {
    const h = host({ live: true });
    assert.deepStrictEqual(await openOwned(h, 's'), { ok: true, session });
    assert.strictEqual(h.opened(), 0);
  });

  test('a session that is not live is opened', async () => {
    const h = host({});
    assert.strictEqual((await openOwned(h, 's')).ok, true);
    assert.strictEqual(h.opened(), 1);
  });

  test('a foreign session is taken over when its owner has let go, refused while it has not', async () => {
    const released = host({ live: true, foreign: [true, false] });
    assert.strictEqual((await openOwned(released, 's')).ok, true);
    assert.strictEqual(released.opened(), 1);
    assert.deepStrictEqual(await openOwned(host({ live: true, foreign: [true] }), 's'), { ok: false, reason: 'foreign' });
  });

  test('a session that cannot be opened is unknown', async () => {
    const h = host({ open: () => Promise.reject(new Error('Unknown session: s')) });
    assert.deepStrictEqual(await openOwned(h, 's'), { ok: false, reason: 'unknown' });
  });
});
