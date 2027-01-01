import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { deleteSandboxText } from "../../../client-core/sync/sandbox-view";
import type { SessionSummary } from "../../../protocol/messages";
import { useStore } from "../../store";

export function DeleteSandboxDialog({ session, open, onOpenChange }: { session: SessionSummary; open: boolean; onOpenChange: (open: boolean) => void }) {
  const { post } = useStore();
  const remote = session.remote;
  if (!remote) { return null; }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="gap-3 text-sm sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="pr-7">Delete the sandbox</DialogTitle>
          <DialogDescription className="text-xs wrap-break-word">{deleteSandboxText(session.name, remote.deviceName)}</DialogDescription>
        </DialogHeader>
        <DialogFooter className="flex-col border-border sm:flex-row sm:justify-end">
          <DialogClose render={<Button variant="outline" size="sm" />}>Keep it</DialogClose>
          <Button variant="destructive" size="sm" onClick={() => { post({ t: "sync-sandbox", sandbox: remote.deviceId, act: "delete" }); onOpenChange(false); }}>Delete sandbox</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
