import { Switch } from "@/components/ui/switch";
import { useId } from "react";
import { acceptWorkView } from "../../../client-core/sync/sync-format";
import type { SyncMachineView } from "../../../protocol/messages";

/** The switch shows what the host last read from disk, so a change that failed never looks done. */
export function SyncAcceptWork({ machine, busy, changing, onChange }: {
  machine: SyncMachineView;
  busy: boolean;
  changing: boolean;
  onChange: (on: boolean) => void;
}) {
  const id = useId();
  const { note, warning } = acceptWorkView(machine);
  return (
    <div className="flex flex-col gap-1">
      <div className="flex min-w-0 items-center justify-between gap-3">
        <span id={`${id}-label`} className="min-w-0 text-sm">Accept work from my other devices</span>
        <Switch
          checked={machine.acceptsWork}
          disabled={busy || (!machine.acceptsWork && machine.program === "missing")}
          aria-labelledby={`${id}-label`}
          aria-describedby={`${id}-note`}
          onCheckedChange={onChange}
        />
      </div>
      <div id={`${id}-note`} className="flex flex-col gap-1 text-xs">
        <p className="text-muted-foreground">{changing ? "Saving…" : note}</p>
        {warning && !changing && <p className="text-attention">{warning}</p>}
      </div>
    </div>
  );
}
