// Keystroke latency while several sessions stream, in headless Chrome over CDP. See README.md.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const { values: opt } = parseArgs({
  options: {
    dist: { type: 'string', default: 'dist' }, panes: { type: 'string', default: '6' }, rate: { type: 'string', default: '30' },
    history: { type: 'string', default: '60' }, seconds: { type: 'string', default: '10' }, throttle: { type: 'string', default: '1' },
    'tool-every': { type: 'string', default: '40' }, 'reduced-motion': { type: 'boolean', default: false }, follow: { type: 'boolean', default: false }, 'scroll-up': { type: 'boolean', default: false },
    profile: { type: 'boolean', default: false }, trace: { type: 'boolean', default: false },
  },
});
const here = fileURLToPath(new URL('.', import.meta.url));

function findChrome() {
  if (process.env.CHROME) return process.env.CHROME;
  const cache = join(homedir(), process.platform === 'darwin' ? 'Library/Caches/ms-playwright' : '.cache/ms-playwright');
  const dirs = existsSync(cache) ? readdirSync(cache).filter((d) => d.startsWith('chromium_headless_shell')).sort().reverse() : [];
  for (const d of dirs) {
    for (const sub of readdirSync(join(cache, d))) {
      const bin = join(cache, d, sub, 'chrome-headless-shell');
      if (existsSync(bin)) return bin;
    }
  }
  throw new Error('No headless Chrome found; set CHROME=/path/to/chrome');
}

const types = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html' };
const server = createServer((req, res) => {
  const p = new URL(req.url, 'http://x').pathname;
  const file = p === '/' ? join(here, 'stream-bench.html')
    : p === '/theme.css' || p === '/stream-bench.js' ? join(here, p.slice(1))
      : p.startsWith('/dist/') ? join(opt.dist, normalize(p.slice(6)).replace(/^(\.\.[\\/])+/, '')) : null;
  if (!file || !existsSync(file)) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'content-type': types[extname(file)] ?? 'text/plain' }).end(readFileSync(file));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));

const profileDir = mkdtempSync(join(tmpdir(), 'marcode-bench-'));
const chrome = spawn(findChrome(), [
  '--headless', '--remote-debugging-port=0', `--user-data-dir=${profileDir}`, '--window-size=1500,1000', '--no-first-run', 'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'] });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  const browserWs = await new Promise((ok, fail) => {
    let err = '';
    chrome.stderr.on('data', (d) => { err += d; const m = /ws:\/\/\S+/.exec(err); if (m) ok(m[0]); });
    chrome.on('exit', () => fail(new Error(`Chrome exited: ${err}`)));
  });
  const targets = await (await fetch(`http://${new URL(browserWs).host}/json`)).json();
  const ws = new WebSocket(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
  await new Promise((r) => { ws.onopen = r; });
  let next = 0;
  const trace = [];
  let traceDone;
  const waiting = new Map();
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (m.method === 'Runtime.exceptionThrown') console.error('page error:', m.params.exceptionDetails.exception?.description);
    if (m.method === 'Tracing.dataCollected') trace.push(...m.params.value);
    if (m.method === 'Tracing.tracingComplete') traceDone();
    if (m.id) { const w = waiting.get(m.id); waiting.delete(m.id); m.error ? w.fail(new Error(m.error.message)) : w.ok(m.result); }
  };
  const cdp = (method, params = {}) => new Promise((ok, fail) => { waiting.set(++next, { ok, fail }); ws.send(JSON.stringify({ id: next, method, params })); });
  const evaluate = async (expression, awaitPromise = false) => {
    const r = await cdp('Runtime.evaluate', { expression, awaitPromise, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description);
    return r.result.value;
  };
  const metrics = async () => Object.fromEntries((await cdp('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));

  await cdp('Runtime.enable'); await cdp('Performance.enable'); await cdp('Page.enable');
  if (opt['reduced-motion']) await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await cdp('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/?panes=${opt.panes}&rate=${opt.rate}&history=${opt.history}&toolEvery=${opt['tool-every']}` });
  const box = `document.querySelector('[data-slot="input-group-textarea"]')`;
  for (let i = 0; !(await evaluate(`document.querySelectorAll('[data-slot="input-group-textarea"]').length === ${opt.panes}`).catch(() => false)); i++) {
    if (i > 100) throw new Error(`panes never rendered: ${await evaluate('document.body.innerText.slice(0, 400)')}`);
    await sleep(100);
  }
  await sleep(1000);
  await evaluate(`${box}.focus()`);
  await cdp('Emulation.setCPUThrottlingRate', { rate: Number(opt.throttle) });
  await evaluate('window.__events.length = 0; window.__longTasks.length = 0;');
  if (opt.follow) await evaluate('window.__watchFollow()');
  if (opt.profile) { await cdp('Profiler.enable'); await cdp('Profiler.start'); }
  if (opt.trace) await cdp('Tracing.start', { categories: 'devtools.timeline', transferMode: 'ReportEvents' });

  const before = await metrics();
  const seconds = Number(opt.seconds);
  let streaming = true;
  const stream = evaluate(`window.__stream(${seconds * 1000})`, true).then((ms) => { streaming = false; return ms; });
  // The last pane is scrolled up mid-stream: it must stay where the reader put it, then follow again once back at the end.
  const lastView = `[...document.querySelectorAll('[data-slot="message-scroller-viewport"]')].at(-1)`;
  const wheel = async (deltaY) => {
    const at = await evaluate(`(() => { const r = ${lastView}.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    await cdp('Input.dispatchMouseEvent', { type: 'mouseWheel', ...at, deltaX: 0, deltaY });
  };
  // The top visible row and its offset, since a cut above the reader may change scrollTop itself.
  const anchor = `(() => { const v = ${lastView}; const top = v.getBoundingClientRect().top; const row = [...v.querySelectorAll('[data-slot="message-scroller-item"]')].find((r) => r.getBoundingClientRect().bottom > top); return row.dataset.messageId + '@' + Math.round(row.getBoundingClientRect().top - top); })()`;
  const reader = opt['scroll-up'] ? (async () => {
    await sleep(seconds * 300); await wheel(-400); await sleep(700);
    const from = await evaluate(anchor); await sleep(seconds * 300); const to = await evaluate(anchor);
    await wheel(100000); await sleep(1000);
    return { stayed: from === to, from, to, followsAgain: await evaluate(`${lastView}.scrollHeight - ${lastView}.clientHeight - ${lastView}.scrollTop <= 8`) };
  })() : undefined;
  let typed = '';
  const acks = [];
  while (streaming) {
    const ch = 'abcdefghij'[typed.length % 10];
    typed += ch;
    acks.push(cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: ch, text: ch }), cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: ch }));
    await sleep(90);
  }
  const streamMs = await stream;
  await Promise.all(acks);
  await sleep(500);
  const after = await metrics();

  if (opt.trace) {
    const done = new Promise((r) => { traceDone = r; });
    await cdp('Tracing.end'); await done;
    const total = new Map();
    for (const e of trace) if (e.ph === 'X') total.set(e.name, (total.get(e.name) ?? 0) + (e.dur ?? 0) / 1000);
    console.log('trace ms (nested events overlap):', [...total].sort((a, b) => b[1] - a[1]).slice(0, 20).map(([n, v]) => `${n}=${v.toFixed(0)}`).join(' '));
  }
  if (opt.profile) {
    const { profile } = await cdp('Profiler.stop');
    const self = new Map();
    const dt = profile.timeDeltas; const byId = new Map(profile.nodes.map((n) => [n.id, n]));
    profile.samples.forEach((id, i) => { const n = byId.get(id).callFrame.functionName || '(anon)'; self.set(n, (self.get(n) ?? 0) + dt[i] / 1000); });
    console.log('self ms:', [...self].sort((a, b) => b[1] - a[1]).slice(0, 25).map(([n, v]) => `${n}=${v.toFixed(0)}`).join(' '));
  }

  const { events, longTasks, value, deltas, follow, offBottomPx, rowsPerPane } = await evaluate(
    `({ events: window.__events, longTasks: window.__longTasks, value: ${box}.value, deltas: window.__stats.deltas, follow: window.__follow,
      offBottomPx: Math.max(...[...document.querySelectorAll('[data-slot="message-scroller-viewport"]')].map((v) => Math.round(v.scrollHeight - v.clientHeight - v.scrollTop))),
      rowsPerPane: Math.max(...[...document.querySelectorAll('[data-slot="message-scroller-content"]')].map((c) => c.querySelectorAll('[data-slot="message-scroller-item"]').length)) })`);
  // Chrome only reports events of 16ms and up, so the rest count as 16.
  const durations = [...events.map((e) => e.duration), ...Array(Math.max(0, typed.length - events.length)).fill(16)].sort((a, b) => a - b);
  const pct = (p) => durations[Math.min(durations.length - 1, Math.floor(durations.length * p))];
  console.log(JSON.stringify({
    dist: opt.dist, panes: +opt.panes, rate: +opt.rate, history: +opt.history, throttle: +opt.throttle, reducedMotion: opt['reduced-motion'], deltas, keys: typed.length, typedOk: value === typed, offBottomPx, rowsPerPane, ...(opt.follow && { follow }), ...(reader && { reader: await reader }),
    keyToPaintMs: { p50: pct(0.5), p95: pct(0.95), max: durations.at(-1) },
    mainThreadBusyPct: Math.round(((after.TaskDuration - before.TaskDuration) / (streamMs / 1000 + 0.5)) * 100),
    layoutMs: Math.round((after.LayoutDuration - before.LayoutDuration) * 1000), styleMs: Math.round((after.RecalcStyleDuration - before.RecalcStyleDuration) * 1000),
    scriptMs: Math.round((after.ScriptDuration - before.ScriptDuration) * 1000), layouts: after.LayoutCount - before.LayoutCount,
    longTasks: longTasks.length, worstTaskMs: Math.round(Math.max(0, ...longTasks)), streamMs: Math.round(streamMs),
  }));
} finally {
  chrome.kill();
  server.close();
  await sleep(300);
  rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 });
}
