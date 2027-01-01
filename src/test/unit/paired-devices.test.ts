import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { suite, test } from 'mocha';
import { PairedDevices } from '../../host/machines/paired-devices';
import { SessionMirror } from '../../host/sync/session-mirror';

suite('PairedDevices', () => {
  test('each paired device says why it cannot take the session, the ones that can first', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'marcode-paired-'));
    const mirror = new SessionMirror(root);
    const can = { acceptsWork: true, commands: 2, projects: ['github.com/a/b'], providers: ['claude'] };
    const infos = { Able: can, Closed: { ...can, acceptsWork: false }, Old: { ...can, commands: 1 }, Elsewhere: { ...can, projects: [] }, Codexer: { ...can, providers: ['codex'] }, Off: can };
    const seen = new Date();
    seen.setHours(0, 1, 0, 0);
    await mirror.setDevices([...Object.keys(infos), 'Silent'].map((name) => ({ deviceId: name, name, online: name !== 'Off', lastSeenAt: seen.getTime() })));
    await mirror.flush();
    await fs.writeFile(path.join(root, 'machines.json'), JSON.stringify(infos));
    const list = await new PairedDevices(root).list({ projectId: 'github.com/a/b', providerId: 'claude', providerName: 'Claude' });
    assert.deepStrictEqual(list.map((m) => [m.name, m.refusal]), [
      ['Able', undefined], ['Closed', 'does not accept work'], ['Codexer', 'does not have Claude'], ['Elsewhere', 'does not have this project'],
      ['Off', 'offline, last seen 00:01'], ['Old', 'Update Marcode on Old'], ['Silent', 'Update Marcode on Silent'],
    ]);
  });

  test('a sandbox made for another session takes no other', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'marcode-paired-'));
    const mirror = new SessionMirror(root);
    await mirror.setDevices([{ deviceId: 'box', name: 'box', online: true, lastSeenAt: 1, restricted: true }, { deviceId: 'old', name: 'old', online: false, lastSeenAt: 1, revoked: true }]);
    await mirror.flush();
    await fs.writeFile(path.join(root, 'machines.json'), JSON.stringify({ box: { acceptsWork: true, commands: 2, projects: ['github.com/a/b'], providers: ['claude'] } }));
    const [box, ...others] = await new PairedDevices(root).list({ projectId: 'github.com/a/b', providerId: 'claude', providerName: 'Claude' });
    assert.deepStrictEqual([box.refusal, others], ['a sandbox made for another session', []]);
  });
});
