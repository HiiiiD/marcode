import * as assert from 'node:assert';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { suite, teardown, test } from 'mocha';
import { configPath } from '../../host/config-file';
import { openSync } from '../../host/sync/open-sync';
import { readRemoteRoster } from '../../host/sync/remote-roster';
import { publishedState } from '../../sync/session-records';
import { SyncClient } from '../../sync/sync-client';
import { cleanUpHosts, type Machine, twoHosts, until } from '../fixtures/two-hosts';

teardown(cleanUpHosts);

suite("commands to another device's session (end to end)", function () {
  this.timeout(60_000);

  test('a message typed on the laptop runs on the desk, and its answer comes back', async () => {
    const { desk, laptop, stop } = await twoHosts();
    const session = await desk.host.manager.create('fake', desk.repo);
    const id = session.state.id;
    session.send('from the desk');
    await until('reachable', () => laptop.row(id)?.remote?.reach === 'ok');
    await laptop.router.handle({ t: 'send', id, text: 'from the laptop' });
    assert.strictEqual(laptop.row(id)?.outgoing?.[0].state, 'sending');
    await until('confirmed', () => laptop.row(id)?.outgoing === undefined);
    const said = async (at: Machine) => (await (await at.host.manager.open(id)).snapshot()).items.flatMap((i) => (i.role === 'user' ? [i.text] : []));
    // Confirmed means shown: nothing is left to arrive.
    assert.deepStrictEqual(await said(laptop), ['from the desk', 'from the laptop']);
    assert.deepStrictEqual(await said(desk), ['from the desk', 'from the laptop']);

    await laptop.router.handle({ t: 'set-permission-mode', id, mode: 'bypass' });
    await until('refused', () => laptop.row(id)?.outgoing?.[0].state === 'failed');
    assert.strictEqual(laptop.row(id)?.outgoing?.[0].reason, 'desk does not allow bypass from other devices.');
    assert.strictEqual(session.state.permissionMode !== 'bypass', true);

    await fs.writeFile(configPath(desk.home), JSON.stringify({ sync: { acceptWork: false } }));
    await laptop.router.handle({ t: 'send', id, text: 'not wanted' });
    await until('refused too', () => laptop.row(id)?.outgoing?.some((o) => o.reason === 'desk does not accept work from other devices.') === true);

    await stop();
    await laptop.router.handle({ t: 'send', id, text: 'nobody listens' });
    await until('unsent', () => laptop.row(id)?.outgoing?.some((o) => o.text === 'nobody listens' && o.state !== 'sending') === true);
    const last = laptop.row(id)?.outgoing?.find((o) => o.text === 'nobody listens');
    assert.strictEqual(last?.state, 'failed', last?.reason);
    assert.strictEqual((await said(desk)).length, 2);
  });

  test('a machine started again stops reading as busy, without anyone opening the session', async () => {
    const { desk, laptop } = await twoHosts();
    const session = await desk.host.manager.create('fake', desk.repo);
    const id = session.state.id;
    // Not the row: an offline machine's always reads idle.
    const heard = async () => (await readRemoteRoster(path.join(laptop.home, 'sync', 'mirror'))).rows.find((r) => r.state.id === id);
    session.send('hello');
    await until('seen', () => laptop.row(id)?.remote?.online === true);
    // All of it, or the next start sends the session again for having never been sent in full.
    await until('sent in full', async () => ((await heard())?.rev ?? 0) > 0);
    await desk.dispose();
    // What a machine that lost power mid-turn last said.
    const sync = openSync(desk.home, false)!;
    const payload = { type: 'session-meta' as const, v: 1 as const, sessionId: id, projectId: session.state.projectId!, relCwd: '.', branch: 'main', state: publishedState({ ...session.state, status: 'running' }) };
    sync.state.setMetaFingerprint(id, JSON.stringify(payload));
    sync.close();
    assert.strictEqual((await new SyncClient(desk.creds).pushRecords([{ recordId: randomBytes(16).toString('hex'), payload }])).ok, true);
    await until('the laptop heard it', async () => (await heard())?.state.status === 'running');
    const back = await desk.again();
    await until('corrected', async () => (await heard())?.state.status === 'idle');
    await until('idle on the laptop', () => laptop.row(id)?.remote?.online === true && laptop.row(id)?.status === 'idle');
    assert.strictEqual(back.host.manager.get(id) === undefined, true);
  });
});
