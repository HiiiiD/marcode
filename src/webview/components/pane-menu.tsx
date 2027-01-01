import { ArrowLeftRightIcon, GitMergeIcon, Maximize2Icon, Minimize2Icon, MonitorDownIcon, MonitorUpIcon, MoreHorizontalIcon, PencilIcon, PinIcon, Trash2Icon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { canHandOff, canMoveBack } from "../../client-core/sync/handoff-dialog";
import { canDeleteSandbox } from "../../client-core/sync/sandbox-view";
import type { SessionSummary } from "../../protocol/messages";
import { useStore } from "../store";
import { leafSessionIds } from "./layout-tree";

/**
 * The pane header's overflow menu. A comfortable header shows the everyday actions as buttons, so there it holds
 * only the rare ones, and is left out rather than opening onto nothing.
 */
export function PaneMenu({ session: s, accessibleTitle, compact, onRename, onReplace, onBringBack, onDeleteSandbox }: {
  session: SessionSummary;
  accessibleTitle: string;
  compact: boolean;
  onRename: () => void;
  onReplace: () => void;
  /** Absent when the session is not in a linked worktree. */
  onBringBack?: () => void;
  onDeleteSandbox: () => void;
}) {
  const { state, post, toggleMaximize, openHandoff, openMoveBack } = useStore();
  const handoff = canHandOff(s);
  const back = canMoveBack(s);
  if (!compact && !handoff && !back && !onBringBack) { return null; }
  const maximized = state.maximizedId === s.id;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={<Button variant="ghost" size="icon-xs" className="shrink-0" />}
        aria-label={`${compact ? "Pane actions" : "More pane actions"} for ${accessibleTitle}`}
      >
        <MoreHorizontalIcon aria-hidden />
      </DropdownMenuTrigger>
      {/* `w-auto`: the menu's default is its anchor's width, a 24px icon button. */}
      <DropdownMenuContent className="w-auto">
        {compact && (
          <>
            <DropdownMenuItem onClick={onRename}>
              <PencilIcon aria-hidden />
              Rename
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => post({ t: "set-pinned", id: s.id, pinned: s.pinned !== true })}>
              <PinIcon aria-hidden />
              {s.pinned === true ? "Unpin" : "Pin"}
            </DropdownMenuItem>
            {leafSessionIds(state.layout.root).length > 1 && (
              <DropdownMenuItem onClick={() => toggleMaximize(s.id)}>
                {maximized ? <Minimize2Icon aria-hidden /> : <Maximize2Icon aria-hidden />}
                {maximized ? "Restore split" : "Maximize pane"}
              </DropdownMenuItem>
            )}
            <DropdownMenuItem onClick={onReplace}>
              <ArrowLeftRightIcon aria-hidden />
              Replace…
            </DropdownMenuItem>
          </>
        )}
        {handoff && (
          <DropdownMenuItem onClick={() => openHandoff(s.id)}>
            <MonitorUpIcon aria-hidden />
            Hand off to another machine…
          </DropdownMenuItem>
        )}
        {back && (
          <DropdownMenuItem onClick={() => openMoveBack(s.id)}>
            <MonitorDownIcon aria-hidden />
            Move back here…
          </DropdownMenuItem>
        )}
        {onBringBack && (
          <DropdownMenuItem onClick={onBringBack}>
            <GitMergeIcon aria-hidden />
            Bring branch back…
          </DropdownMenuItem>
        )}
        {canDeleteSandbox(s) && (
          <DropdownMenuItem variant="destructive" onClick={onDeleteSandbox}>
            <Trash2Icon aria-hidden />
            Delete sandbox…
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
