import { useEffect, useState } from "react";
import type { SessionId } from "../../protocol/messages";
import { useClientSelector } from "../store";

/**
 * Whether this request was already answered from here, so a second click does nothing. Reset when an answer for
 * another device did not get through: the card is then the only way to give it again.
 */
export function useAnswered(sessionId: SessionId, requestId: string): [boolean, (answered: boolean) => void] {
  const [answered, setAnswered] = useState(false);
  const missed = useClientSelector((s) => s.byId[sessionId]?.summary.outgoing?.some((c) => c.requestId === requestId && c.state !== "sending") ?? false);
  useEffect(() => { if (missed) { setAnswered(false); } }, [missed]);
  return [answered, setAnswered];
}
