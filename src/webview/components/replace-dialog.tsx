import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { SessionSummary } from "../../protocol/messages";
import { usePost } from "../store";

/** Not `destructive`: the old session is only hidden from the split, but swapping it out unasked would surprise. */
export function ReplaceDialog({ session, open, onOpenChange }: { session: SessionSummary; open: boolean; onOpenChange: (open: boolean) => void }) {
  const post = usePost();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="gap-3 text-xs">
        <DialogHeader>
          <div className="border-b border-border pr-7 pb-2">
            <DialogTitle className="text-sm">Replace {session.name}?</DialogTitle>
          </div>
        </DialogHeader>
        <p className="text-muted-foreground">
          A fresh session opens in its place. The current session isn&apos;t closed — it stays
          in the roster, hidden from the split.
        </p>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" size="sm" />}>
            Cancel
          </DialogClose>
          <Button
            variant="default"
            size="sm"
            onClick={() => {
              post({ t: "replace-session", id: session.id });
              onOpenChange(false);
            }}
          >
            Replace
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
