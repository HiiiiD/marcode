import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { suite, test } from 'mocha';
import { IdleStop } from '../../machine/idle-stop';
import { tmpDir } from '../fixtures/git-repos';

const MIN = 60_000;

async function rig(files: 'sandbox' | 'computer' = 'sandbox') {
  const home = await tmpDir('mar-idle-');
  const file = (name: string) => path.join(home, 'sandbox', name);
  if (files === 'sandbox') {
    await fs.mkdir(path.join(home, 'sandbox'));
    await fs.writeFile(file('idle'), '30\n');
    await fs.writeFile(file('stop.sh'), 'exit 0');
    await fs.writeFile(file('woken'), '');
  }
  const w = { busy: false, sessions: 1, heard: true as boolean | (() => Promise<boolean>), stop: async () => {}, t: 0 };
  const did: string[] = [];
  const idle = new IdleStop({
    home, log: () => {}, now: () => w.t, busy: async () => w.busy, sessions: () => w.sessions, hostIdleMinutes: async () => 5,
    announce: async (stopped) => { did.push(stopped ? 'says stopped' : 'says awake'); },
    caughtUp: async () => (typeof w.heard === 'function' ? w.heard() : w.heard), stop: async () => { did.push('stops'); await w.stop(); },
  });
  const wake = async () => { const at = new Date(Date.now() + 5_000); await fs.utimes(file('woken'), at, at); };
  const at = async (minutes: number) => { w.t = minutes * MIN; await idle.look(); return did.splice(0); };
  return { w, idle, at, wake };
}

suite('IdleStop', () => {
  test('only a sandbox stops itself', async () => {
    const r = await rig('computer');
    assert.deepStrictEqual([await r.at(0), await r.at(500)], [[], []]);
  });

  test('once nothing ran for its idle time, of which its host was open for five minutes', async () => {
    const r = await rig();
    assert.deepStrictEqual([await r.at(0), await r.at(24), await r.at(25)], [[], [], ['says stopped', 'stops']]);
    assert.deepStrictEqual(await r.at(27), [], 'it is on its way down');
  });

  test('work starts the time over', async () => {
    const r = await rig();
    r.w.busy = true;
    assert.deepStrictEqual(await r.at(20), []);
    r.w.busy = false;
    assert.deepStrictEqual([await r.at(44), await r.at(45)], [[], ['says stopped', 'stops']]);
  });

  test('before its session is there, getting it ready may take longer than a short idle time', async () => {
    const r = await rig();
    r.w.sessions = 0;
    assert.deepStrictEqual([await r.at(29), await r.at(30)], [[], ['says stopped', 'stops']]);
  });

  test('being started, or asked for something, while it says goodbye keeps it on', async () => {
    const r = await rig();
    await r.at(0);
    r.w.heard = async () => { await r.wake(); return true; };
    assert.deepStrictEqual(await r.at(25), ['says stopped', 'says awake']);
    r.w.heard = async () => { r.w.busy = true; return true; };
    assert.deepStrictEqual([await r.at(49), await r.at(50)], [[], ['says stopped', 'says awake']]);
  });

  test('with the sync server out of reach it stays, and tries again a minute later', async () => {
    const r = await rig();
    r.w.heard = false;
    assert.deepStrictEqual(await r.at(25), ['says stopped', 'says awake']);
    r.w.heard = true;
    assert.deepStrictEqual([await r.at(25.5), await r.at(26)], [[], ['says stopped', 'stops']]);
  });

  test('one that is still there five minutes later says so, and tries again after another while', async () => {
    const r = await rig();
    r.w.stop = async () => { throw new Error('no'); };
    await r.at(25);
    assert.deepStrictEqual([await r.at(30), await r.at(30.1)], [[], ['says awake']]);
    assert.deepStrictEqual([await r.at(55), await r.at(55.1)], [[], ['says stopped', 'stops']]);
  });

  test('one that was paused by its provider and started again is awake at once', async () => {
    const r = await rig();
    await r.at(0);
    await r.at(25);
    await r.wake();
    assert.deepStrictEqual(await r.at(25.1), ['says awake']);
  });
});
