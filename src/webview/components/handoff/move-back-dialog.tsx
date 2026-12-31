import { useEffect } from "react";
import { useStore } from "../../store";
import { MoveDialog } from "../move-dialog";

/** Panel-level: opened from the pane of a session that was handed off. */
export function MoveBackDialog() {
  const { state, post, openMoveBack } = useStore();
  const id = state.moveOpen;
  useEffect(() => { if (id !== undefined) { post({ t: "request-move-panel", id }); } }, [id, post]);
  return <MoveDialog id={id ?? null} move={state.move} sessions={state.sessions} post={post} onClose={() => openMoveBack(undefined)} />;
}
