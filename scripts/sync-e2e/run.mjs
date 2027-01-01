#!/usr/bin/env node
// Device sync end to end, in Docker: a sync server and two device containers ("desk", "laptop"),
// each a real host with its own disk, driven over HTTP. Usage: node scripts/sync-e2e/run.mjs [--keep]
import { execFileSync, spawnSync } from 'node:child_process';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const keep = process.argv.includes('--keep');
const SERVER = 'http://10.77.0.10:8787';
const desk = 'http://127.0.0.1:17001';
const laptop = 'http://127.0.0.1:17002';
const compose = (...args) => execFileSync('docker', ['compose', '-f', path.join(here, 'compose.yml'), ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const t0 = Date.now();
const log = (s) => { console.log(`[${((Date.now() - t0) / 1000).toFixed(0).padStart(4)}s] ${s}`); };

async function call(base, method, route, body) {
  const res = await fetch(`${base}${route}`, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const json = await res.json().catch(() => null);
  if (!res.ok) { throw new Error(`${method} ${base}${route}: ${json?.error ?? res.status}`); }
  return json;
}
const get = (b, r) => call(b, 'GET', r);
const post = (b, r, body = {}) => call(b, 'POST', r, body);

async function until(what, probe, ms = 30_000, gap = 500) {
  const deadline = Date.now() + ms;
  let last;
  while (Date.now() < deadline) {
    try { last = await probe(); if (last) { return last; } } catch (err) { last = err.message; }
    await sleep(gap);
  }
  throw new Error(`timed out: ${what} (last: ${JSON.stringify(last)})`);
}

async function step(name, work) {
  try { await work(); log(`PASS  ${name}`); } catch (err) { failures++; log(`FAIL  ${name}: ${err.message}`); }
}

const row = async (base, id) => (await get(base, '/sessions')).find((s) => s.id === id);
const texts = async (base, id) => (await get(base, `/items?id=${id}`)).map((i) => i.text).filter(Boolean);

log('building the driver and images');
execFileSync('node', [path.join(here, 'build.mjs')], { stdio: 'inherit' });
spawnSync('docker', ['compose', '-f', path.join(here, 'compose.yml'), 'down', '-v'], { stdio: 'ignore' });
compose('up', '-d', '--build');
try {
  await until('both drivers up', async () => (await get(desk, '/health')) && (await get(laptop, '/health')), 60_000);
  const code = await until('the bootstrap code', async () => /MRB-[0-9A-Z-]+/.exec(compose('logs', 'server'))?.[0]);

  await step('desk enrolls, laptop joins with a pairing code, both hosts start', async () => {
    await post(desk, '/enroll', { server: SERVER, code });
    const { code: pairing } = await post(desk, '/pair');
    await post(laptop, '/join', { server: SERVER, code: pairing });
    await post(desk, '/start');
    await post(laptop, '/start');
  });

  let live;
  await step("laptop lists desk's session, read-only, and follows it live", async () => {
    ({ id: live } = await post(desk, '/session', { text: 'zebra migration plan for the billing service' }));
    await until('remote row on laptop', async () => (await row(laptop, live))?.remote?.deviceName === 'desk');
    await until('first message on laptop', async () => (await texts(laptop, live)).includes('zebra migration plan for the billing service'));
    await post(desk, '/send', { id: live, text: 'second turn, written on desk' });
    await until('second message on laptop', async () => (await texts(laptop, live)).includes('second turn, written on desk'), 15_000);
  });

  await step("a session closed on desk is found by laptop's recall", async () => {
    await post(desk, '/close', { id: live });
    await until('recall hit on laptop', async () => (await get(laptop, '/recall?q=zebra billing')).includes(live), 40_000);
  });

  const client = (message) => post(laptop, '/client', { message });
  const count = async (base, id, text) => (await texts(base, id)).filter((t) => t === text).length;
  const settled = (id) => until('the desk confirmed it', async () => { const r = await row(laptop, id); return r?.remote && !r.outgoing; }, 45_000);
  const refusal = (id) => until('a refusal', async () => (await row(laptop, id))?.outgoing?.find((c) => c.state !== 'sending'), 45_000);

  let worked;
  await step("laptop messages desk's session and reads the answer; one turned off refuses", async () => {
    ({ id: worked } = await post(desk, '/session', { text: 'started on desk' }));
    await until('the desk refuses work at first', async () => (await row(laptop, worked))?.remote?.reach === 'closed');
    await client({ t: 'send', id: worked, text: 'too early' });
    const early = await refusal(worked);
    if (early.state !== 'failed' || !early.reason.includes('does not accept work')) { throw new Error(JSON.stringify(early)); }
    await client({ t: 'discard-command', id: worked, commandId: early.id });
    await post(desk, '/accept', { on: true });
    await until('the desk takes work', async () => (await row(laptop, worked))?.remote?.reach === 'ok', 90_000);
    await client({ t: 'send', id: worked, text: 'typed on the laptop' });
    await settled(worked);
    const seen = await texts(laptop, worked);
    if (seen.at(-2) !== 'typed on the laptop' || seen.at(-1) !== 'ok') { throw new Error(JSON.stringify(seen)); }
    if (await count(desk, worked, 'too early') !== 0) { throw new Error('a refused message ran'); }
  });

  await step('laptop approves one request on desk and stops another', async () => {
    const { id: approved } = await post(desk, '/ask', { text: 'rm -rf build' });
    await until('waiting on laptop', async () => (await row(laptop, approved))?.status === 'awaiting-approval');
    const ask = await until('the request on laptop', async () => (await get(laptop, `/items?id=${approved}`)).find((i) => i.role === 'permission'));
    await client({ t: 'permission-decision', id: approved, requestId: ask.requestId, decision: { allow: true } });
    await settled(approved);
    await until('done on desk', async () => (await row(desk, approved)).status === 'idle');
    const { id: stopped } = await post(desk, '/ask', { text: 'rm -rf dist' });
    await until('waiting on laptop', async () => (await row(laptop, stopped))?.status === 'awaiting-approval');
    await client({ t: 'interrupt', id: stopped });
    await settled(stopped);
    await until('stopped on desk', async () => (await row(desk, stopped)).status === 'idle');
  });

  await step('desk is killed as a message arrives; it runs once or says it cannot tell', async () => {
    await client({ t: 'send', id: worked, text: 'sent as the desk dies' });
    compose('kill', 'desk');
    compose('start', 'desk');
    await until('desk driver back', async () => (await get(desk, '/health')).started, 60_000);
    const end = await until('an outcome', async () => {
      const r = await row(laptop, worked);
      if (!r?.remote) { return undefined; }
      return r.outgoing ? r.outgoing.find((c) => c.state !== 'sending') : { state: 'done' };
    }, 90_000);
    await sleep(3000);
    const runs = await count(desk, worked, 'sent as the desk dies');
    if (runs > 1 || (end.state === 'done' && runs !== 1) || (end.state === 'failed' && runs !== 0)) { throw new Error(`${end.state}, ran ${runs} times`); }
    log(`      ${end.state}, ran ${runs} time(s)`);
  });

  let moved;
  await step('a session moves from desk to laptop and continues there', async () => {
    ({ id: moved } = await post(desk, '/session', { text: 'please move me to the laptop' }));
    await until('remote row on laptop', async () => (await row(laptop, moved))?.remote);
    const panel = await get(laptop, `/panel?id=${moved}`);
    if (panel.mode !== 'move') { throw new Error(`panel mode ${panel.mode}: ${panel.reason ?? ''}`); }
    await post(laptop, '/move', { id: moved });
    const done = await until('move done', async () => {
      const seen = await get(laptop, `/move?id=${moved}`);
      const last = seen.at(-1);
      if (last?.state === 'failed') { throw new Error(last.reason); }
      return last?.state === 'done' ? last : undefined;
    }, 60_000);
    if ((await row(laptop, moved))?.remote) { throw new Error('still remote on laptop'); }
    await post(laptop, '/send', { id: moved, text: 'continuing on the laptop' });
    await until('desk lists it as laptop\'s', async () => (await row(desk, moved))?.remote?.deviceName === 'laptop', 30_000);
    await until('desk sees the laptop turn', async () => (await texts(desk, moved)).includes('continuing on the laptop'), 30_000);
    log(`      thread: ${done.thread}`);
  });

  await step('a session leaves a desk with nothing open but its listener', async () => {
    const { id } = await post(desk, '/session', { text: 'desk is closed when this moves' });
    await until('remote row on laptop', async () => (await row(laptop, id))?.remote);
    await sleep(2000);
    await post(desk, '/listen-only');
    if ((await get(desk, '/health')).started) { throw new Error('desk still has its host open'); }
    await post(laptop, '/move', { id });
    await until('move done', async () => {
      const last = (await get(laptop, `/move?id=${id}`)).at(-1);
      if (last?.state === 'failed') { throw new Error(last.reason); }
      return last?.state === 'done';
    }, 60_000);
    if (!(await get(desk, '/health')).started) { throw new Error('desk was never woken'); }
  });

  // From the laptop to the desk, with an unpushed commit and an uncommitted file.
  const handOver = async (branch, prompt) => {
    const { id } = await post(laptop, '/unfinished', { branch });
    const machine = await until('the desk can take it', async () => {
      const panel = await get(laptop, `/machines?id=${id}`);
      const m = panel.machines.find((x) => x.name === 'desk' && !x.refusal);
      if (!m) { throw new Error(JSON.stringify(panel)); }
      return m;
    }, 90_000);
    await client({ t: 'hand-off', id, deviceId: machine.id, prompt, cancelTurn: false });
    return id;
  };
  const ours = async (id) => {
    const r = await row(laptop, id);
    if (r?.handoff?.failed) { throw new Error(r.handoff.failed); }
    return r;
  };
  const onDesk = async (id, branch, prompt, ms = 90_000, clean = true) => {
    await until('the desk has it and the laptop knows', async () => (await ours(id))?.remote?.handedOff && (await row(desk, id)) && !(await row(desk, id)).remote, ms);
    await until('the message ran once', async () => (await row(desk, id)).status === 'idle' && await count(desk, id, prompt) === 1, 30_000);
    const tree = await get(desk, `/tree?id=${id}`);
    if (tree.head !== branch || tree.status !== '?? loose.txt') { throw new Error(JSON.stringify(tree)); }
    const here = await get(laptop, '/tree');
    if (here.head !== branch || here.status !== '?? loose.txt') { throw new Error(`the laptop's files changed: ${JSON.stringify(here)}`); }
    await sleep(3000);
    if (await count(desk, id, prompt) !== 1) { throw new Error('the message ran twice'); }
    if (clean) { await post(laptop, '/clean'); }
  };

  await step('a session with unfinished code goes to a desk with no project open, and says when it finished', async () => {
    await post(desk, '/listen-only');
    const id = await handOver('closed-desk', 'finish it over there');
    await onDesk(id, 'closed-desk', 'finish it over there');
    await until('the laptop marks it finished', async () => (await row(laptop, id)).finishedAt);
  });

  await step('desk is killed once the code landed; it still arrives, once', async () => {
    const trees = await get(desk, '/worktrees');
    const id = await handOver('killed-desk', 'survive the desk');
    await until('the code landed', async () => (await ours(id)).remote || await get(desk, '/worktrees') > trees, 60_000, 30);
    compose('kill', 'desk');
    compose('start', 'desk');
    await until('desk driver back', async () => (await get(desk, '/health')).started, 60_000);
    await onDesk(id, 'killed-desk', 'survive the desk', 180_000);
  });

  await step('laptop is killed after it let go; the desk still gets it, once', async () => {
    const id = await handOver('killed-laptop', 'survive the laptop');
    await until('the laptop let go', async () => { const r = await ours(id); return r.remote || r.handoff?.step === 'landing'; }, 60_000, 30);
    compose('kill', 'laptop');
    compose('start', 'laptop');
    await until('laptop driver back', async () => (await get(laptop, '/health')).started, 60_000);
    await onDesk(id, 'killed-laptop', 'survive the laptop', 180_000);
  });

  const isBack = async (id, branch, message) => {
    const { remote, cwd } = await row(laptop, id);
    const tree = await get(laptop, '/tree');
    if (remote || cwd !== tree.cwd) { throw new Error(`not in its folder: ${JSON.stringify({ remote, cwd })}`); }
    if (tree.branch !== branch || tree.head !== message || tree.status !== '?? loose.txt' || tree.loose !== `${message}\n`) { throw new Error(JSON.stringify(tree)); }
    await until('desk lists it as the laptop\'s', async () => (await row(desk, id))?.remote?.deviceName === 'laptop', 60_000);
  };
  await step('a session comes back with the work done on desk, which no longer accepts any', async () => {
    const id = await handOver('there-and-back', 'do it over there');
    await onDesk(id, 'there-and-back', 'do it over there', 90_000, false);
    await post(desk, '/work', { id, message: 'done on desk' });
    await post(desk, '/accept', { on: false });
    await post(laptop, '/move', { id });
    await until('move done', async () => {
      const last = (await get(laptop, `/move?id=${id}`)).at(-1);
      if (last?.state === 'failed') { throw new Error(last.reason); }
      return last?.state === 'done';
    }, 60_000);
    await isBack(id, 'there-and-back', 'done on desk');
    await post(desk, '/accept', { on: true });
    await post(laptop, '/clean');
  });

  await step('laptop is killed while a session comes back; it ends up in one place, with the code', async () => {
    const id = await handOver('killed-return', 'do this one too');
    await onDesk(id, 'killed-return', 'do this one too', 90_000, false);
    await post(desk, '/work', { id, message: 'returned' });
    await post(laptop, '/move', { id });
    const at = await until('the code is on its way', async () => {
      const last = (await get(laptop, `/move?id=${id}`)).at(-1);
      return last?.state === 'done' || ['code', 'thread', 'claim'].includes(last?.step) ? last.step ?? last.state : undefined;
    }, 60_000, 5);
    compose('kill', 'laptop');
    compose('start', 'laptop');
    await until('laptop driver back', async () => (await get(laptop, '/health')).started, 60_000);
    log(`      killed at: ${at}`);
    // The dead process's lock counts for 20 seconds; until then the folder may hold what it was in the middle of.
    const settled = await until('it is here, or its folder is as it was left', async () => {
      const r = await row(laptop, id);
      if (!r) { throw new Error('not listed yet'); }
      if (!r.remote) { return 'here'; }
      const tree = await get(laptop, '/tree');
      if (tree.head !== 'killed-return' || tree.loose !== 'killed-return\n') { throw new Error(`half updated: ${JSON.stringify(tree)}`); }
      return 'as it was left';
    }, 60_000);
    log(`      after the restart: ${settled}`);
    if (settled !== 'here') {
      // The desk has it again once it hears that the laptop gave up.
      await until('moved back on another try', async () => {
        const last = (await get(laptop, `/move?id=${id}`)).at(-1);
        if (last?.state === 'done') { return true; }
        if (!last || last.state === 'failed') { await post(laptop, '/move', { id }); }
        return false;
      }, 90_000, 3000);
    }
    await isBack(id, 'killed-return', 'returned');
    await post(laptop, '/clean');
  });

  let taken;
  await step('desk dies with unsent work; laptop takes over; desk comes back and keeps it as a fork', async () => {
    ({ id: taken } = await post(desk, '/session', { text: 'work that will be taken over' }));
    await until('remote row on laptop', async () => (await row(laptop, taken))?.remote);
    await sleep(3000);
    compose('stop', 'server');
    await post(desk, '/send', { id: taken, text: 'written while the server was down' });
    compose('stop', 'desk');
    compose('start', 'server');
    log('      waiting out the 1-minute take-over threshold');
    await until('take over offered', async () => (await get(laptop, `/panel?id=${taken}`)).mode === 'take-over', 150_000);
    await post(laptop, '/move', { id: taken, takeOver: true });
    await until('take over done', async () => {
      const last = (await get(laptop, `/move?id=${taken}`)).at(-1);
      if (last?.state === 'failed') { throw new Error(last.reason); }
      return last?.state === 'done';
    }, 60_000);
    const notice = (await texts(laptop, taken)).at(-1) ?? '';
    if (!notice.startsWith('Taken over from desk')) { throw new Error(`notice: ${notice}`); }
    compose('start', 'desk');
    await until('desk driver back', async () => (await get(desk, '/health')).started, 60_000);
    const fork = await until('fork on desk', async () => (await get(desk, '/sessions')).find((s) => s.origin === 'fork' && s.parentId === taken), 60_000);
    const forkTexts = await texts(desk, fork.id);
    if (!forkTexts.includes('written while the server was down')) { throw new Error(`fork lacks the offline turn: ${JSON.stringify(forkTexts)}`); }
    await until("desk shows the original as laptop's", async () => (await row(desk, taken))?.remote?.deviceName === 'laptop', 30_000);
    log(`      fork: "${fork.title}"`);
  });

  await step('a session deleted on laptop disappears from desk', async () => {
    await post(laptop, '/delete', { id: moved });
    await until('gone on desk', async () => !(await row(desk, moved)), 30_000);
  });
} catch (err) {
  failures++;
  log(`ABORT ${err.message}`);
} finally {
  if (failures > 0) { for (const s of ['desk', 'laptop', 'server']) { console.log(`--- ${s} logs (tail) ---\n${compose('logs', '--tail', '40', s)}`); } }
  if (!keep) { spawnSync('docker', ['compose', '-f', path.join(here, 'compose.yml'), 'down', '-v'], { stdio: 'ignore' }); }
}
log(failures === 0 ? 'ALL PASSED' : `${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
