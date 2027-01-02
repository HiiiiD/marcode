import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { ClockPlusIcon, MoreHorizontalIcon, SquareIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";
import { deleteSandboxText, sandboxLine, stopWorkingText } from "../../../client-core/sync/sandbox-view";
import type { SandboxAct, SyncSandboxView } from "../../../protocol/messages";
import { InlineConfirm } from "./inline-confirm";

const ACTS = {
  stop: { icon: SquareIcon, label: "Stop" },
  keep: { icon: ClockPlusIcon, label: "Keep longer" },
  delete: { icon: Trash2Icon, label: "Delete…" },
} as const;

function SandboxRow({ sandbox, onAct }: { sandbox: SyncSandboxView; onAct: (act: SandboxAct) => void }) {
  const [asking, setAsking] = useState<"stop" | "delete">();
  const { text, problem, acts } = sandboxLine(sandbox);
  const choose = (act: SandboxAct) => {
    if (act === "delete" || (act === "stop" && sandbox.working)) { setAsking(act); } else { onAct(act); }
  };
  return (
    <li className="flex min-w-0 flex-col gap-1.5 py-1.5">
      <div className="flex min-w-0 items-center gap-2">
        <div className="min-w-0 flex-1">
          <p title={sandbox.name} className="truncate text-sm">{sandbox.name}</p>
          <p role="status" className="text-xs wrap-break-word text-muted-foreground">{text}</p>
          {problem && <p className="text-xs wrap-break-word text-attention">{problem}</p>}
        </div>
        {acts.length > 0 && (
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button variant="ghost" size="icon-xs" className="shrink-0 text-muted-foreground" aria-label={`More actions for the sandbox of ${sandbox.name}`} />}>
              <MoreHorizontalIcon aria-hidden />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-auto min-w-36">
              {acts.map((act) => {
                const { icon: Icon, label } = ACTS[act];
                return (
                  <DropdownMenuItem key={act} variant={act === "delete" ? "destructive" : "default"} onClick={() => choose(act)}>
                    <Icon aria-hidden />
                    {label}
                  </DropdownMenuItem>
                );
              })}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
      {asking && acts.includes(asking) && (
        <InlineConfirm
          text={asking === "delete" ? deleteSandboxText(sandbox.name, sandbox.provider) : stopWorkingText(sandbox.name)}
          action={asking === "delete" ? "Delete" : "Stop"}
          onCancel={() => setAsking(undefined)}
          onConfirm={() => { setAsking(undefined); onAct(asking); }}
        />
      )}
    </li>
  );
}

export function SyncSandboxList({ sandboxes, onAct }: { sandboxes: SyncSandboxView[]; onAct: (id: string, act: SandboxAct) => void }) {
  return (
    <ul className="flex flex-col divide-y divide-border">
      {sandboxes.map((s) => <SandboxRow key={s.id} sandbox={s} onAct={(act) => onAct(s.id, act)} />)}
    </ul>
  );
}
