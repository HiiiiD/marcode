import type { TranscriptItem, TranscriptPatch } from '../../protocol/messages';
import type { LiveFrame } from '../../sync/live-client';

type Answer = Extract<TranscriptItem, { role: 'assistant' }>;
interface Written { text: string; thinking: string }
interface Live { id: string; ts: number; after?: string; text: string; thinking: string; /** The clients have it. */ shown: boolean }

const KEPT = 20;

const covers = (longer: Written, shorter: Written): boolean => longer.text.startsWith(shorter.text) && longer.thinking.startsWith(shorter.thinking);
const writtenOf = (item: Answer): Written => ({ text: item.text, thinking: item.thinking ?? '' });

/**
 * One remote session as its clients see it: the mirrored transcript, with answers that are still being written on top.
 * The transcript has the last word, except an older version of the same answer.
 */
export class LiveView {
  private readonly known = new Set<string>();
  /** Given to the clients from here, before the transcript had them. */
  private readonly added = new Set<string>();
  private last: string | undefined;
  private readonly lives = new Map<string, Live>();
  /** The newest answer of the transcript: what comes late adds to it, or is in it already. */
  private newest?: Written & { id: string };

  /** `ready`: whether a new item can be shown now; if not, it is shown with the next thing that happens. */
  constructor(private readonly emit: (patch: TranscriptPatch) => void, private readonly ready: () => boolean = () => true) {}

  start(items: TranscriptItem[]): void {
    for (const { id } of items) { this.known.add(id); }
    this.last = items.at(-1)?.id;
    for (const live of this.lives.values()) { if (live.shown && live.after === this.last) { this.last = live.id; } }
    const answer = items.filter((i): i is Answer => i.role === 'assistant').at(-1);
    if (answer) { this.newest = { id: answer.id, ...writtenOf(answer) }; }
  }

  /** One that does not join on is left out: whoever starts watching later is sent everything from the start. */
  frame(f: LiveFrame): void {
    const known = this.lives.get(f.itemId);
    const mirrored = this.newest?.id === f.itemId ? this.newest : undefined;
    const live = known
      ?? { id: f.itemId, ts: f.ts, ...(f.after !== undefined ? { after: f.after } : {}), text: mirrored?.text ?? '', thinking: mirrored?.thinking ?? '', shown: this.known.has(f.itemId) };
    const next = { text: live.text, thinking: live.thinking };
    for (const field of ['text', 'thinking'] as const) {
      const piece = f[field];
      if (!piece) { continue; }
      if (piece.at > next[field].length) { return; }
      next[field] = next[field].slice(0, piece.at) + piece.add;
    }
    // An old one again, or one the transcript has overtaken.
    if (covers(live, next)) { if (known && !known.shown) { this.show(known); } return; }
    Object.assign(live, next);
    this.lives.set(live.id, live);
    while (this.lives.size > KEPT) { this.lives.delete(this.lives.keys().next().value!); }
    this.show(live);
  }

  private answer({ id, ts, text, thinking }: Live): Answer { return { id, ts, role: 'assistant', text, ...(thinking ? { thinking } : {}) }; }

  private show(live: Live): void {
    if (live.shown) { this.emit({ op: 'replace', item: this.answer(live) }); return; }
    if (live.after === undefined || live.after !== this.last || !this.ready()) { return; }
    live.shown = true;
    this.known.add(live.id);
    this.added.add(live.id);
    this.last = live.id;
    this.emit({ op: 'append', item: this.answer(live) });
  }

  private ahead(item: TranscriptItem): Live | undefined {
    const live = this.lives.get(item.id);
    if (!live || item.role !== 'assistant') { return undefined; }
    const written = writtenOf(item);
    return covers(live, written) && !covers(written, live) ? live : undefined;
  }

  /** What the clients are to be told when this arrives with the transcript. */
  mirrored(patch: TranscriptPatch): TranscriptPatch[] {
    if (patch.op === 'delta' || patch.parentItemId !== undefined) { return [patch]; }
    const { item } = patch;
    const live = this.ahead(item);
    const had = this.added.has(item.id);
    if (item.role === 'assistant') { this.newest = { id: item.id, ...writtenOf(item) }; }
    if (!live) { this.lives.delete(item.id); }
    if (patch.op === 'replace' || had) { return live?.shown ? [] : [{ op: 'replace', item }]; }
    this.known.add(item.id);
    this.last = item.id;
    if (live) { live.shown = true; }
    return [{ op: 'append', item: live ? this.answer(live) : item }];
  }

  /** After something was mirrored: what waited for it can go on. */
  settle(): void { for (const live of [...this.lives.values()]) { if (!live.shown) { this.show(live); } } }

  /** The transcript as the clients have it. */
  over(items: TranscriptItem[]): TranscriptItem[] {
    const out = items.map((item) => { const live = this.ahead(item); return live?.shown ? this.answer(live) : item; });
    for (const live of this.lives.values()) {
      if (!live.shown || out.some((i) => i.id === live.id)) { continue; }
      const at = out.findIndex((i) => i.id === live.after);
      if (at >= 0) { out.splice(at + 1, 0, this.answer(live)); }
    }
    return out;
  }
}
