import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import * as assert from "assert";
import type { MovePanel, SessionState } from "../../protocol/messages";
import { catalog, layoutOf, snapshot, summary } from "../fixtures/protocol";
import { posted, renderApp, sendFromHost } from "./harness";

const remote: NonNullable<SessionState["remote"]> = {
  deviceId: "d", deviceName: "PC-desk", online: true, lastSeenAt: 1, relCwd: ".", reach: "ok", handedOff: true,
};
const panel: MovePanel = { id: "a", mode: "move", checkouts: [], back: { root: "/w/repo" }, thread: "restored", ownerName: "PC-desk", lastSeenAt: 1 };
const asked = () => posted().filter((m) => m.t === "request-move-panel").length;

function render(over: Partial<NonNullable<SessionState["remote"]>> = {}) {
  renderApp();
  const row = { remote: { ...remote, ...over } };
  sendFromHost({
    t: "hydrate", sessions: [summary("a", row)], layout: layoutOf(["a"]), snapshots: [snapshot("a", row)], catalog: catalog(), unavailable: [], usage: {},
  });
}

suite("moving a handed-off session back from the sidebar", () => {
  test("the strip asks, says where the code goes, and sends it there", async () => {
    render();
    await userEvent.click(screen.getByRole("button", { name: "Move back" }));
    assert.strictEqual(asked(), 1);
    screen.getByText("Checking where it can go…");
    screen.getByRole("heading", { name: /back here$/ });
    sendFromHost({ t: "move-panel", panel });
    screen.getByText("The code goes back into repo if nothing changed there. Otherwise it gets a new worktree.");
    assert.strictEqual(screen.queryAllByRole("radio").length, 0);
    await userEvent.click(screen.getByRole("button", { name: "Move back" }));
    assert.deepStrictEqual(posted().filter((m) => m.t === "move-session"), [{ t: "move-session", id: "a", target: { root: "/w/repo" }, cancelTurn: false }]);
    sendFromHost({ t: "move-status", id: "a", status: { state: "done", sessionId: "a", thread: "restored" } });
    sendFromHost({ t: "sessions-changed", sessions: [summary("a")] });
    assert.strictEqual(screen.queryByRole("dialog") === null, true);
    assert.strictEqual(screen.queryByText(/on PC-desk/) === null, true);
  });

  test("the pane menu opens it too, also while the other machine is off", async () => {
    render({ online: false });
    assert.strictEqual(screen.queryByRole("button", { name: "Move back" }) === null, true);
    await userEvent.click(screen.getByLabelText("More pane actions for Session a"));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Move back here…" }));
    assert.strictEqual(asked(), 1);
  });

  test("hidden, it goes on in the pane, and a failure is not lost", async () => {
    render();
    await userEvent.click(screen.getByRole("button", { name: "Move back" }));
    sendFromHost({ t: "move-panel", panel });
    sendFromHost({ t: "move-status", id: "a", status: { state: "waiting", step: "reply" } });
    await userEvent.click(screen.getByRole("button", { name: "Hide" }));
    screen.getByText("Moving back from PC-desk…");
    await waitFor(() => { assert.strictEqual(document.activeElement?.textContent, "Show"); });
    await userEvent.click(screen.getByRole("button", { name: "Show" }));
    screen.getByText("Step 1 of 5 · Waiting for PC-desk to hand it over…");
    await userEvent.click(screen.getByRole("button", { name: "Hide" }));
    sendFromHost({ t: "move-status", id: "a", status: { state: "failed", reason: "PC-desk did not answer." } });
    screen.getByText("Moving back did not finish. PC-desk did not answer.");
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    assert.strictEqual(screen.queryByText(/did not answer/) === null, true);
    // Failed with the dialog closed again: dismissed, it is gone for good.
    await userEvent.click(screen.getByRole("button", { name: "Close" }));
    sendFromHost({ t: "move-panel", panel });
    sendFromHost({ t: "move-status", id: "a", status: { state: "failed", reason: "PC-desk did not answer." } });
    await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    assert.strictEqual(screen.queryByText(/did not answer/) === null, true);
  });
});
