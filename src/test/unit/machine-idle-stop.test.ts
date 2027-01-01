import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { suite, test } from 'mocha';
import { IdleStop } from '../../machine/idle-stop';
import { tmpDir } from '../fixtures/git-repos';

const MIN = 60_000;

async function rig(files: 'sandbox' | 'computer' = 'sandbox', idleMinutes = '30') {
  const home = await tmpDir('mar-idle-');
  const file = (name: string) => path.join(home, 'sandbox', name);
  if (files === 'sandbox') {
    await fs.mkdir(path.join(home, 'sandbox'));
    await fs.writeFile(file('idle'), `${idleMinutes}\n`);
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
  const at = async (minutes: number) => { w.t = minutes * MIN; await idle.look(); if (idle.leaving) { await new Promise((r) => setTimeout(r, 5)); } return did.splice(0); };
  /** Looks every twelve seconds, like the listener does more often. */
  const through = async (from: number, to: number) => { const seen: string[] = []; for (let m = from; m <= to; m += 0.2) { seen.push(...await at(m)); } return seen; };
  return { w, idle, at, through, wake, file };
}

suite('IdleStop', () => {
  test('only a sandbox stops itself', async () => {
    const r = await rig('computer');
    assert.deepStrictEqual([await r.at(0), await r.at(500)], [[], []]);
  });

  test('once nothing ran for its idle time', async () => {
    const r = await rig();
    assert.deepStrictEqual([await r.at(0), await r.at(29), await r.at(30)], [[], [], ['says stopped', 'stops']]);
    assert.strictEqual(r.idle.leaving, true);
    assert.deepStrictEqual(await r.through(30.2, 33), [], 'it is on its way down');
  });

  test('off and back on too fast to notice, it stays for who started it', async () => {
    const r = await rig();
    await r.at(0);
    await r.at(30);
    await r.wake();
    assert.deepStrictEqual(await r.through(30.2, 30.8), [], 'it may still go off');
    assert.deepStrictEqual([await r.at(31.2), r.idle.leaving], [['says awake'], false]);

    const slow = await rig();
    slow.w.stop = () => new Promise(() => {});
    await slow.at(0);
    await slow.at(30);
    await slow.wake();
    assert.deepStrictEqual(await slow.through(30.2, 34), [], 'its provider is still being asked');
  });

  test('work starts the time over, and then its host was open for five minutes of it', async () => {
    const r = await rig();
    r.w.busy = true;
    assert.deepStrictEqual(await r.at(20), []);
    r.w.busy = false;
    assert.deepStrictEqual([await r.at(44), await r.at(45)], [[], ['says stopped', 'stops']]);
  });

  test('before its session is there, getting it ready may take longer than a short idle time', async () => {
    const r = await rig('sandbox', '5');
    r.w.sessions = 0;
    assert.deepStrictEqual([await r.at(29), await r.at(30)], [[], ['says stopped', 'stops']]);
  });

  test('being started, or asked for something, while it says goodbye keeps it on', async () => {
    const r = await rig();
    await r.at(0);
    let asked = 0;
    r.w.heard = async () => { if (++asked === 2) { await r.wake(); } return true; };
    assert.deepStrictEqual(await r.at(30), ['says stopped', 'says awake']);
    asked = 0;
    r.w.heard = async () => { if (++asked === 2) { r.w.busy = true; } return true; };
    assert.deepStrictEqual([await r.at(59), await r.at(60), r.idle.leaving], [[], ['says stopped', 'says awake'], false]);
  });

  test('with the sync server out of reach it stays and says nothing, tries again each minute, and stops after three hours', async () => {
    const r = await rig();
    r.w.heard = false;
    assert.deepStrictEqual(await r.at(30), []);
    r.w.heard = true;
    assert.deepStrictEqual([await r.at(30.5), await r.at(31)], [[], ['says stopped', 'stops']]);
    const gone = await rig();
    gone.w.heard = false;
    assert.deepStrictEqual([await gone.at(30), await gone.at(209), await gone.at(210)], [[], [], ['says stopped', 'stops']]);
  });

  test('one that cannot stop itself goes on saying that it is stopped until somebody starts it, and tries again after a while', async () => {
    const r = await rig();
    r.w.stop = async () => { throw new Error('no'); };
    await r.at(0);
    assert.deepStrictEqual(await r.at(30), ['says stopped', 'stops']);
    assert.deepStrictEqual(await r.through(30.2, 60), []);
    assert.deepStrictEqual(await r.through(60.2, 60.6), ['stops']);
    await r.wake();
    assert.deepStrictEqual(await r.at(60.8), ['says awake']);
  });

  test('a stop command that never ends holds up nothing', async () => {
    const r = await rig();
    r.w.stop = () => new Promise(() => {});
    await r.at(0);
    assert.deepStrictEqual(await r.at(30), ['says stopped', 'stops']);
    assert.deepStrictEqual(await r.through(30.2, 36), []);
    await r.wake();
    assert.deepStrictEqual(await r.at(36.2), ['says awake']);
  });

  test('one started while it was still going down stays down for now: its work would be cut off', async () => {
    const r = await rig();
    await r.at(0);
    await r.at(30);
    await r.wake();
    assert.deepStrictEqual(await r.at(30.2), []);
  });

  test('one that was paused by its provider and started again is awake at once', async () => {
    const r = await rig();
    await r.at(0);
    await r.at(30);
    assert.deepStrictEqual([await r.at(31), r.idle.leaving], [['says awake'], false]);
  });

  test('a machine without the mark of who started it stops all the same', async () => {
    const r = await rig();
    await fs.rm(r.file('woken'));
    assert.deepStrictEqual([await r.at(0), await r.at(10), await r.at(30)], [[], [], ['says stopped', 'stops']]);
  });
});
