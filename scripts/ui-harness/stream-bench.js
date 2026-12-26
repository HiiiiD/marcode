// Page half of stream-bench.mjs: N synthetic sessions streaming Markdown into the real bundle.
const q = new URLSearchParams(location.search);
const PANES = Number(q.get('panes') ?? 6);
const RATE = Number(q.get('rate') ?? 30);
const HISTORY = Number(q.get('history') ?? 60);
document.documentElement.className = document.body.className = 'vscode-dark';

const PARA = 'The **daemon** owns every session, so a `postMessage` per chunk reaches each pane; see [the store](src/webview/store.tsx) for details.\n\n';
const BLOCK = `## Findings\n\n${PARA}- first point with \`code\`\n- second point\n\n\`\`\`ts\nconst a = items.map((i) => i.id);\nreturn a.filter(Boolean);\n\`\`\`\n\n| file | lines |\n|---|---|\n| store.tsx | 170 |\n| app.tsx | 160 |\n\n${PARA}`;
const REPLY = BLOCK.repeat(16);
const CHUNK = 24;
// Every this many chunks a pane finishes its message and runs one tool call, so transcripts grow while streaming.
const TOOL_EVERY = Number(q.get('toolEvery') ?? 40);

const ids = Array.from({ length: PANES }, (_, i) => `bench-${i}`);
const now = Date.now();
const summary = (id, i) => ({
  id, providerId: 'fake', model: 'fake-large', effort: 'medium', title: `Bench ${i}`, name: `bench-${i}`,
  cwd: '/bench', mode: 'default', status: 'running', createdAt: now, updatedAt: now, open: true,
});
const history = (id) => Array.from({ length: HISTORY }, (_, i) => {
  const base = { id: `${id}-h${i}`, ts: now - (HISTORY - i) * 1000 };
  if (i % 6 === 0) return { ...base, role: 'user', text: `Question ${i}` };
  if (i % 6 === 5) return { ...base, role: 'assistant', text: BLOCK };
  return {
    ...base, role: 'tool', toolId: base.id, tool: { kind: 'command', label: 'Bash', command: `yarn test ${i}` },
    state: 'ok', output: { kind: 'text', text: 'ok\n'.repeat(20) },
  };
});

const send = (data) => window.postMessage(data, '*');
window.__stats = { deltas: 0 };

function hydrate() {
  const cols = Math.min(3, PANES);
  const leaf = (id, n) => ({ kind: 'leaf', sessionId: id, size: 100 / n });
  const groups = Array.from({ length: cols }, (_, c) => ids.filter((_, i) => i % cols === c));
  send({
    t: 'hydrate', sessions: ids.map(summary),
    layout: {
      root: {
        kind: 'split', orientation: 'horizontal', size: 100,
        children: groups.map((g) => ({ kind: 'split', orientation: 'vertical', size: 100 / cols, children: g.map((id) => leaf(id, g.length)) })),
      },
      presets: [], focusedSessionId: ids[0],
    },
    snapshots: ids.map((id, i) => ({
      ...summary(id, i), items: history(id), hasMore: false, pending: [], pendingQuestions: [], mcpServers: [], pendingAttachments: [],
    })),
    catalog: [{
      id: 'fake', displayName: 'Fake', permissionModes: [{ id: 'default', default: true }],
      models: [{ id: 'fake-large', displayName: 'Fake Large', efforts: ['medium'] }],
    }],
    unavailable: [], probing: false, usage: {}, showCacheTimer: false, favoriteModels: [],
  });
}

window.acquireVsCodeApi = () => ({
  postMessage(msg) { if (msg.t === 'ready') hydrate(); },
  getState: () => undefined,
  setState() {},
});

// Catches up on whatever fell due while the thread was blocked: the real host queues, it does not slow down.
window.__stream = (ms) => new Promise((done) => {
  const start = performance.now();
  const total = Math.floor((ms / 1000) * RATE);
  const patch = (id, p) => send({ t: 'session-patch', id, patch: p });
  const open = (id, n) => patch(id, { op: 'append', item: { id: `${id}-live${n}`, ts: Date.now(), role: 'assistant', text: '' } });
  const tool = (id, n, state) => ({
    id: `${id}-tool${n}`, ts: Date.now(), role: 'tool', toolId: `${id}-tool${n}`, state,
    tool: { kind: 'command', label: 'Bash', command: `yarn lint ${n}` }, ...(state === 'ok' && { output: { kind: 'text', text: 'ok' } }),
  });
  for (const id of ids) open(id, 0);
  let sent = 0;
  const tick = () => {
    const due = Math.min(total, Math.floor(((performance.now() - start) / 1000) * RATE));
    for (; sent < due; sent++) {
      for (const id of ids) {
        const at = (sent * CHUNK) % REPLY.length;
        const turn = Math.floor(sent / TOOL_EVERY);
        if (sent > 0 && sent % TOOL_EVERY === 0) {
          patch(id, { op: 'append', item: tool(id, turn, 'running') });
          patch(id, { op: 'replace', item: tool(id, turn, 'ok') });
          open(id, turn);
        }
        window.__stats.deltas++;
        patch(id, { op: 'delta', itemId: `${id}-live${turn}`, field: 'text', delta: REPLY.slice(at, at + CHUNK) });
      }
    }
    if (sent < total) { setTimeout(tick, 4); } else { done(performance.now() - start); }
  };
  tick();
});

const events = (window.__events = []);
new PerformanceObserver((list) => {
  for (const e of list.getEntries()) if (e.name === 'keydown') events.push({ duration: e.duration, delay: e.processingStart - e.startTime });
}).observe({ type: 'event', durationThreshold: 16, buffered: true });
const longTasks = (window.__longTasks = []);
new PerformanceObserver((list) => { for (const e of list.getEntries()) longTasks.push(e.duration); }).observe({ type: 'longtask', buffered: true });

// How far each painted frame leaves a pane from its end. An observer added in the frame runs after the panel's own, so
// it sees the scroll position that frame paints.
window.__follow = { samples: 0, off: 0, longestMs: 0, worstPx: 0 };
window.__watchFollow = () => {
  const views = [...document.querySelectorAll('[data-slot="message-scroller-viewport"]')];
  const since = new Map();
  const probe = document.body.appendChild(document.createElement('div'));
  probe.style.cssText = 'position:fixed;width:1px;visibility:hidden';
  const f = window.__follow;
  const frame = () => {
    const ro = new ResizeObserver(() => {
      ro.disconnect();
      const t = performance.now();
      for (const v of views) {
        const px = v.scrollHeight - v.clientHeight - v.scrollTop;
        f.samples++;
        if (px > 2) {
          f.off++; f.worstPx = Math.max(f.worstPx, Math.round(px));
          if (!since.has(v)) since.set(v, t);
        } else if (since.has(v)) { f.longestMs = Math.max(f.longestMs, Math.round(t - since.get(v))); since.delete(v); }
      }
    });
    ro.observe(probe);
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
};

await import('/dist/webview.js');
