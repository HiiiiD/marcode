import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { suite, teardown, test } from 'mocha';
import { AccountCache } from '../../host/account-cache/account-cache';
import { configPath } from '../../host/config-file';
import { MachinePublisher } from '../../host/sync/machine-publisher';
import { saveRecord } from '../../sandbox/records';
import { writeCredentials, type SyncCredentials } from '../../sync/credentials';
import { SyncState } from '../../sync/sync-state';

const cleanups: Array<() => void> = [];
teardown(() => { while (cleanups.length) { cleanups.pop()!(); } });

const creds = (deviceId: string): SyncCredentials => ({
  server: 'http://127.0.0.1:1', deviceId, deviceName: 'desk', token: 't', keys: { publicKey: 'p', privateKey: 'q' }, syncKeys: [{ epoch: 1, key: 'k' }],
} as SyncCredentials);

async function rig() {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'marcode-machine-pub-'));
  const state = new SyncState(path.join(home, 'state.sqlite'));
  cleanups.push(() => state.close());
  await writeCredentials(home, creds('d1'));
  const write = (config: unknown) => fs.writeFile(configPath(home), typeof config === 'string' ? config : JSON.stringify(config));
  const publisher = new MachinePublisher({ home, state });
  return { home, state, write, publisher, sent: () => state.peek(10).map((r) => r.payload) };
}

suite('MachinePublisher', () => {
  test('announces accepting work, usable providers and the projects that are really here', async () => {
    const r = await rig();
    const cache = AccountCache.open(path.join(r.home, 'account.sqlite'));
    const models = [{ id: 'm', label: 'M', displayName: 'M', name: 'M' }] as never;
    for (const instance of ['work-claude', 'claude', 'codex', 'opencode2']) {
      cache.writeCatalog({ instance, models: instance === 'opencode2' ? [] : models, fetchedAt: 1 });
    }
    cache.close();
    await r.write({
      enabledProviders: ['claude', 'opencode2'], providerInstances: [{ id: 'work-claude', kind: 'claude', displayName: 'Work' }],
      sync: { acceptWork: true, excludeProjects: ['github.com/a/secret'] },
    });
    r.state.recordCheckout('github.com/a/z', r.home);
    r.state.recordCheckout('github.com/a/b', r.home);
    r.state.recordCheckout('github.com/a/gone', path.join(r.home, 'gone'));
    r.state.recordCheckout('github.com/a/secret', r.home);
    r.state.recordCheckout('local:/x', r.home);
    await r.publisher.publish();
    assert.deepStrictEqual(r.sent(), [{
      type: 'machine-info', v: 1, acceptsWork: true, providers: ['claude', 'work-claude'], projects: ['github.com/a/b', 'github.com/a/z'], commands: 2,
    }]);
  });

  test('sends again only when something changed, or this machine paired anew', async () => {
    const r = await rig();
    await r.write({});
    await r.publisher.publish();
    await r.publisher.publish();
    assert.strictEqual(r.sent().length, 1);
    await r.write({ sync: { acceptWork: true } });
    await r.publisher.publish();
    assert.strictEqual(r.sent().length, 2);
    await writeCredentials(r.home, creds('d2'));
    await r.publisher.publish();
    assert.strictEqual(r.sent().length, 3);
  });

  test('repeats itself once a day, for a device that could not read it when it was sent', async () => {
    const r = await rig();
    await r.write({});
    let now = Date.UTC(2026, 0, 1, 12);
    const publisher = new MachinePublisher({ home: r.home, state: r.state, now: () => now });
    await publisher.publish();
    now += 60 * 60_000;
    await publisher.publish();
    assert.strictEqual(r.sent().length, 1);
    now += 24 * 60 * 60_000;
    await publisher.publish();
    assert.strictEqual(r.sent().length, 2);
  });

  test('says nothing rather than "off" when config.json cannot be read', async () => {
    const r = await rig();
    await r.write('{ not json');
    await r.publisher.publish();
    assert.deepStrictEqual(r.sent(), []);
  });

  test('names the sandboxes made here, and keeps the list while one of their files cannot be read', async () => {
    const r = await rig();
    await r.write({ sandboxes: { mine: { type: 'boat' } } });
    const made = { provider: 'mine', name: 'n', createdAt: 1, account: 'me', id: 'b1', deviceId: 'dS', session: { id: 's1', workspace: '/w', prompt: 'secret plans' }, stage: 'given' as const };
    await saveRecord(r.home, { key: 'k1', ...made });
    await saveRecord(r.home, { key: 'k2', ...made, stage: 'setup' });
    await saveRecord(r.home, { key: 'k3', ...made, gone: true });
    await r.publisher.publish();
    const last = () => r.sent().at(-1) as { sandboxes?: object[]; stopped?: true };
    assert.deepStrictEqual(last().sandboxes, [{ deviceId: 'dS', type: 'boat', account: 'me', id: 'b1', name: 'n', sessionId: 's1', createdAt: 1 }]);
    await fs.writeFile(path.join(r.home, 'sandboxes', 'machines', 'k2.json'), '{');
    await r.publisher.setStopped(true);
    assert.deepStrictEqual([last().sandboxes?.length, last().stopped], [1, true]);
    await r.publisher.setStopped(false);
    assert.strictEqual('stopped' in last(), false);
  });
});
