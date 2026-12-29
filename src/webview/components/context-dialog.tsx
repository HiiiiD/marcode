import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { formatTokens } from "@/format";
import { cn } from "@/lib/utils";
import { useEffect, useRef } from "react";
import { clampPercent, DANGER_PERCENT } from "../../client-core/context-format";
import type { ContextResult, SessionState } from "../../protocol/messages";
import type { PaneShell } from "../lib/client-store";
import { useStore } from "../store";
import { MemoryFiles } from './context-memory';

export { DANGER_PERCENT };

/**
 * Three hues from the theme's own git/chart tokens, softened so the bar stays
 * calm: the legend swatches have to be told apart at a glance, which three
 * strengths of one blue could not do.
 */
const SLICE_FILL = {
  system: "bg-git-modified/80",
  memory: "bg-git-renamed/80",
  conversation: "bg-git-added/80",
  free: "bg-muted-foreground/25",
} as const;

type SliceKey = keyof typeof SLICE_FILL;

/**
 * The window as a single 100% track, because these four numbers are parts of
 * one whole. Four independent 0–100 bars said the opposite, and at the
 * everyday values — 2%, 0%, 2%, 96% — three of them rendered as an empty
 * groove beside one full one, which is noise where a shape should be.
 */
function StackedBar({ slices }: { slices: { key: SliceKey; percent: number }[] }) {
  return (
    <div className="flex h-2 overflow-hidden rounded-full bg-muted" aria-hidden="true">
      {slices.map(({ key, percent }) => (
        <span
          key={key}
          data-slice={key}
          data-percent={percent}
          className={SLICE_FILL[key]}
          // A slice under about half a percent rounds to nothing at this
          // width. It is present, so it gets the thinnest mark that still
          // reads as one — being a hair wide than true beats vanishing.
          style={{ width: `${percent}%`, minWidth: percent > 0 ? "2px" : undefined }}
        />
      ))}
    </div>
  );
}

function Row({ slice, label, percent }: { slice: SliceKey; label: string; percent: number }) {
  const value = clampPercent(percent);
  return (
    <div className="flex items-center gap-2 py-1">
      {/* Centered, not baseline-aligned: the swatch has no text in it, so a
          baseline is inferred from its box edge and lands a pixel or two off
          the label it keys. */}
      <span aria-hidden="true" data-swatch={slice} className={cn("size-2 shrink-0 rounded-xs", SLICE_FILL[slice])} />
      <span className="min-w-0 flex-1 truncate" title={label}>
        {label}
      </span>
      <span className={cn("shrink-0 tabular-nums", slice === "free" ? "text-muted-foreground" : undefined)}>
        {value}%
      </span>
    </div>
  );
}

function UsageRow({ label, tokens }: { label: string; tokens: number }) {
  return (
    <div className="flex items-center gap-2 py-0.5">
      <span className="min-w-0 flex-1 truncate">{label}</span>
      <span className="shrink-0 tabular-nums">{formatTokens(tokens)}</span>
    </div>
  );
}

function UsageSection({ usage }: { usage: SessionState["usage"] }) {
  if (!usage?.normal) { return null; }
  return (
    <div className="space-y-1 border-t border-border pt-2">
      <p className="text-muted-foreground">Token usage</p>
      <div className="space-y-2">
      <div>
        <UsageRow label="Input" tokens={usage.normal.inputTokens} />
        <UsageRow label="Output" tokens={usage.normal.outputTokens} />
        <UsageRow label="Cache read" tokens={usage.normal.cacheReadTokens} />
        <UsageRow label="Cache write" tokens={usage.normal.cacheCreationTokens} />
      </div>
      {usage.subagent && (
        <div className="border-t border-border pt-1.5">
          {/* Secondary, not a fourth peer row group: this is a provider-specific
              breakdown of the normal total above, not an independent figure. */}
          <p className="pb-0.5 text-muted-foreground">Subagents</p>
          <UsageRow label="Input" tokens={usage.subagent.inputTokens} />
          <UsageRow label="Output" tokens={usage.subagent.outputTokens} />
          <UsageRow label="Cache read" tokens={usage.subagent.cacheReadTokens} />
          <UsageRow label="Cache write" tokens={usage.subagent.cacheCreationTokens} />
        </div>
      )}
      </div>
    </div>
  );
}

function Body({
  result,
  onOpenFile,
  onRetry,
}: {
  result: ContextResult | undefined;
  onOpenFile: (path: string) => void;
  onRetry: () => void;
}) {
  if (!result) {
    return (
      <div className="space-y-1.5 py-1" aria-busy="true">
        {[0, 1, 2, 3].map((i) => (
          // `bg-muted` is the popover's own surface colour, so a skeleton
          // drawn in it is invisible against the panel it sits on and the
          // pending state reads as a broken empty box. The placeholder has
          // to be a shade the surface is not.
          <div key={i} className="h-3 animate-pulse rounded bg-muted-foreground/20" />
        ))}
      </div>
    );
  }

  if (!result.ok) {
    // Reopening the dialog refetches, but that is an invisible recovery
    // path: the way out of the error state has to be on screen.
    return (
      <div className="flex items-baseline gap-2 py-1">
        <p className="min-w-0 flex-1 text-muted-foreground">{result.reason}</p>
        <Button variant="link" size="xs" className="h-auto shrink-0 px-0 font-normal" onClick={onRetry}>
          Retry
        </Button>
      </div>
    );
  }

  const b = result.breakdown;
  const slices: { key: SliceKey; percent: number }[] = [
    { key: "system", percent: clampPercent(b.systemPercent) },
    { key: "memory", percent: clampPercent(b.memoryPercent) },
    { key: "conversation", percent: clampPercent(b.conversationPercent) },
    { key: "free", percent: clampPercent(b.freePercent) },
  ];
  const pct = (key: SliceKey) => slices.find((s) => s.key === key)!.percent;
  const tokens =
    b.usedTokens !== undefined && b.windowTokens !== undefined
      ? `${formatTokens(b.usedTokens)} of ${formatTokens(b.windowTokens)} tokens`
      : undefined;
  return (
    // min-w-0: DialogContent is a grid, and a grid item's default min-width
    // is content-based (`auto`), not 0. Without this a long memory path's
    // min-content width wins and the row spills past the dialog's capped
    // width instead of ever reaching the flex truncation below.
    <div className="min-w-0 space-y-3">
      <div className="space-y-1.5">
        <StackedBar slices={slices} />
        {/* Under the bar, not in the header: the percentages are the reading,
            and this names the window they are percentages *of* — which is
            what tells a 17% session on a 258k window apart from one on 1M.
            Tied to the bar's own spacing so it reads as that bar's caption
            rather than as a fifth row of the list below. */}
        {tokens && <p className="text-right tabular-nums text-muted-foreground">{tokens}</p>}
      </div>
      <div>
        {!b.totalOnly && <Row slice="system" label="System prompt" percent={pct("system")} />}
        {!b.totalOnly && <Row slice="memory" label="Memory" percent={pct("memory")} />}
        {!b.totalOnly && <MemoryFiles breakdown={b} onOpenFile={onOpenFile} />}
        <Row slice="conversation" label={b.totalOnly ? 'Used context' : 'Conversation'} percent={pct("conversation")} />
        <Row slice="free" label="Free" percent={pct("free")} />
        {b.totalOnly && <p className="py-1 text-muted-foreground">Includes system instructions, tools and conversation; separate usage is not reported.</p>}
      </div>
      {b.totalOnly && <div className="min-w-0 border-t border-border pt-2">
        <p>Memory files</p>
        <MemoryFiles breakdown={b} onOpenFile={onOpenFile} />
      </div>}
    </div>
  );
}

/**
 * The context inventory for one session. Two doors lead here — the ring in
 * the composer and the intercepted `/context` command — so the surface is
 * controlled by whoever owns those, and the fetch lives here rather than in
 * either door.
 */
export function ContextDialog({
  pane,
  open,
  onOpenChange,
}: {
  pane: PaneShell;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { state, post } = useStore();
  const id = pane.summary.id;
  const result = state.contextBySession[id];
  // Same basis as the bar below (100 − free) once the breakdown is on
  // screen: the pushed `contextPercent` can trail a breakdown this dialog
  // already shows, which read as two different totals in one dialog. Before
  // the reply, or if it failed, the pushed value is the only reading.
  const headerPercent = result?.ok
    ? Math.round(100 - clampPercent(result.breakdown.freePercent))
    : pane.summary.contextPercent;
  const popupRef = useRef<HTMLDivElement>(null);

  // Pulled, not pushed: the inventory is static-ish and must not ride every
  // transcript patch. Refetched on each open so a long-lived session never
  // shows a stale list — and here rather than in the openers, so the two
  // doors cannot drift apart.
  useEffect(() => {
    if (open) {
      post({ t: "request-context", id });
    }
  }, [open, id, post]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent ref={popupRef} initialFocus={popupRef} className="gap-3 text-xs">
        <DialogHeader>
          {/* pr-7 clears the close button, which is positioned over this
              row's top-right corner. Without it the reading — the one number
              the header exists to give — sits under the X. */}
          <div className="flex items-baseline justify-between gap-2 border-b border-border pr-7 pb-2">
            <DialogTitle className="text-sm">Context</DialogTitle>
            <span
              className={cn(
                "tabular-nums text-muted-foreground",
                headerPercent !== undefined && headerPercent >= DANGER_PERCENT && "text-destructive",
              )}
            >
              {headerPercent === undefined ? "unavailable" : `${headerPercent}% used`}
            </span>
          </div>
        </DialogHeader>
        <Body
          result={result}
          onOpenFile={(path) => post({ t: "open-file", id, path })}
          onRetry={() => post({ t: "request-context", id })}
        />
        <UsageSection usage={pane.summary.usage} />
      </DialogContent>
    </Dialog>
  );
}
