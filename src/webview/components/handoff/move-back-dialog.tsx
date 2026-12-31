import { useEffect, useRef } from "react";
import { useStore } from "../../store";
import { MoveDialog } from "../move-dialog";

/** The strip's button, whatever it says: it stands where the one that opened the dialog was. */
export const moveBackButtonId = (id: string): string => `move-back-${id}`;

/** Panel-level: opened from the pane of a session that was handed off. */
export function MoveBackDialog() {
  const { state, post, openMoveBack } = useStore();
  const id = state.moveOpen;
  const last = useRef(id);
  if (id !== undefined) { last.current = id; }
  useEffect(() => { if (id !== undefined) { post({ t: "request-move-panel", id }); } }, [id, post]);
  return (
    <MoveDialog
      id={id ?? null} move={state.move} sessions={state.sessions} post={post} onClose={() => openMoveBack(undefined)}
      finalFocus={() => (last.current === undefined ? null : document.getElementById(moveBackButtonId(last.current)))}
    />
  );
}
