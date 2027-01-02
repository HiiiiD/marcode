import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import * as assert from "assert";
import type { HandoffPanel, SessionSnapshot, SessionState } from "../../protocol/messages";
import { catalog, layoutOf, snapshot, summary } from "../fixtures/protocol";
import { posted, renderApp, sendFromHost } from "./harness";

const panel = (over: Partial<HandoffPanel> = {}): HandoffPanel => ({
  id: "a", branch: "main", unpushed: 2, files: 0, machines: [{ id: "desk", name: "PC-desk" }, { id: "tower", name: "Tower", refusal: "does not accept work" }], ...over,
});
const remote = (over: Partial<NonNullable<SessionState["remote"]>> = {}) => ({
  deviceId: "d", deviceName: "PC-desk", online: true, lastSeenAt: 1, relCwd: ".", reach: "ok" as const, handedOff: true as const, ...over,
});

function hydrate(over: Partial<SessionSnapshot> = {}, open = true) {
  const { items: _items, pending: _pending, ...row } = over;
  sendFromHost({
    t: "hydrate", sessions: [summary("a", row), summary("b")], layout: layoutOf([open ? "a" : "b"]),
    snapshots: [open ? snapshot("a", over) : snapshot("b")], catalog: catalog(), unavailable: [], usage: {},
  });
}

async function openDialog(over: Partial<SessionSnapshot> = {}, answer: HandoffPanel | null = panel()) {
  renderApp();
  hydrate(over);
  await userEvent.click(screen.getByLabelText("More pane actions for Session a"));
  await userEvent.click(await screen.findByRole("menuitem", { name: /Hand off to another machine/ }));
  if (answer) { sendFromHost({ t: "handoff-panel", panel: answer }); }
}
const gone = (text: string | RegExp) => screen.queryByText(text) === null;
const sent = () => posted().filter((m) => m.t === "hand-off");

suite("handing a session off from the sidebar", () => {
  test("the menu asks the host, then sends the choice with its message and closes", async () => {
    await openDialog({}, null);
    assert.deepStrictEqual(posted().filter((m) => m.t === "request-handoff-panel"), [{ t: "request-handoff-panel", id: "a" }]);
    screen.getByText("Checking your machines…");
    sendFromHost({ t: "handoff-panel", panel: panel() });
    screen.getByText("The conversation goes, with 2 commits not pushed yet on main.");
    await userEvent.type(screen.getByLabelText("Message to continue with"), "finish it");
    await userEvent.click(screen.getByRole("button", { name: "Hand off" }));
    assert.deepStrictEqual(sent(), [{ t: "hand-off", id: "a", deviceId: "desk", prompt: "finish it", cancelTurn: false }]);
    assert.strictEqual(screen.queryByRole("dialog") === null, true);
  });

  test("a machine that cannot take it is listed with the reason and cannot be picked", async () => {
    await openDialog();
    screen.getByText("does not accept work");
    const tower = screen.getByRole("radio", { name: /Tower/ });
    assert.strictEqual(tower.getAttribute("aria-disabled") === "true" || tower.hasAttribute("disabled"), true);
  });

  test("what to know about a sandbox shows once it is picked", async () => {
    await openDialog({}, panel({ machines: [{ id: "desk", name: "PC-desk" }, { id: "new:boat", name: "New sandbox on Boat", note: "It can read everything." }] }));
    assert.strictEqual(screen.queryByText("It can read everything.") === null, true);
    await userEvent.click(screen.getByRole("radio", { name: /New sandbox on Boat/ }));
    screen.getByText("It can read everything.");
  });

  test("a running turn can be stopped", async () => {
    await openDialog({ status: "running" });
    await userEvent.click(screen.getByRole("checkbox", { name: "Stop the running turn instead of waiting for it" }));
    await userEvent.click(screen.getByRole("button", { name: "Hand off" }));
    assert.strictEqual(sent()[0]?.t === "hand-off" && sent()[0].cancelTurn, true);
  });

  test("an answer for another session is not shown", async () => {
    await openDialog({}, null);
    sendFromHost({ t: "handoff-panel", panel: panel({ id: "b" }) });
    screen.getByText("Checking your machines…");
  });

  test("a refreshed answer keeps what was picked and typed", async () => {
    await openDialog({}, panel({ machines: [{ id: "desk", name: "PC-desk" }, { id: "lap", name: "Laptop" }] }));
    await userEvent.click(screen.getByRole("radio", { name: /Laptop/ }));
    await userEvent.type(screen.getByLabelText("Message to continue with"), "go");
    sendFromHost({ t: "handoff-panel", panel: panel({ prompt: "older", machines: [{ id: "desk", name: "PC-desk" }, { id: "lap", name: "Laptop" }] }) });
    await userEvent.click(screen.getByRole("button", { name: "Hand off" }));
    assert.deepStrictEqual(sent(), [{ t: "hand-off", id: "a", deviceId: "lap", prompt: "go", cancelTurn: false }]);
  });

  test("the message of a handoff that failed is there again", async () => {
    await openDialog({}, panel({ prompt: "finish it" }));
    assert.strictEqual((screen.getByLabelText("Message to continue with") as HTMLTextAreaElement).value, "finish it");
  });

  test("what blocks it is said, and the button is off", async () => {
    await openDialog({}, panel({ blocked: "A merge is in progress." }));
    screen.getByText("A merge is in progress.");
    assert.strictEqual((screen.getByRole("button", { name: "Hand off" }) as HTMLButtonElement).disabled, true);
  });

  test("without sync it leads to the setup", async () => {
    await openDialog({}, panel({ setup: true, machines: [] }));
    await userEvent.click(screen.getByRole("button", { name: "Set up sync" }));
    assert.strictEqual(posted().some((m) => m.t === "sync-open"), true);
    assert.strictEqual(gone(/Hand off "/), true);
  });

  test("a session of another machine has no such entry", () => {
    renderApp();
    hydrate({ remote: remote({ handedOff: undefined }) });
    assert.strictEqual(screen.queryByLabelText("More pane actions for Session a") === null, true);
  });
});

suite("a session on its way to another machine", () => {
  test("says how far it is, and can be called off only at first", async () => {
    renderApp();
    hydrate({ handoff: { deviceName: "PC-desk", step: "offer" } });
    screen.getByText("Asking PC-desk to take this session…");
    await userEvent.click(screen.getByRole("button", { name: "Cancel handoff" }));
    assert.deepStrictEqual(posted().filter((m) => m.t === "dismiss-handoff"), [{ t: "dismiss-handoff", id: "a" }]);
    sendFromHost({ t: "sessions-changed", sessions: [summary("a", { handoff: { deviceName: "PC-desk", step: "code" } })] });
    screen.getByText("Sending the code to PC-desk. Keep this computer on.");
    assert.strictEqual(screen.queryByRole("button", { name: "Cancel handoff" }) === null, true);
    assert.strictEqual((screen.getByLabelText("Message") as HTMLTextAreaElement).disabled, true, "nothing said now would travel");
  });

  test("while its sandbox is made the session stays usable, and it can be called off", async () => {
    renderApp();
    hydrate({ handoff: { deviceName: "New sandbox on Boat", step: "setup", detail: "installing Marcode" } });
    screen.getByText("New sandbox on Boat: installing Marcode… Keep this computer on.");
    assert.strictEqual((screen.getByLabelText("Message") as HTMLTextAreaElement).disabled, false);
    await userEvent.click(screen.getByRole("button", { name: "Cancel handoff" }));
    assert.deepStrictEqual(posted().filter((m) => m.t === "dismiss-handoff"), [{ t: "dismiss-handoff", id: "a" }]);
  });

  test("one stranded at a machine that is gone can be taken back", async () => {
    renderApp();
    hydrate({ handoff: { deviceName: "PC-desk", stranded: true, lastSeenAt: 1 } });
    screen.getByText("PC-desk took this session, then went offline before its work arrived here.");
    assert.strictEqual((screen.getByLabelText("Message") as HTMLTextAreaElement).disabled, true);
    assert.strictEqual(screen.queryByRole("button", { name: "Try again" }) === null, true);
    await userEvent.click(screen.getByRole("button", { name: "Take back" }));
    assert.deepStrictEqual(posted().filter((m) => m.t === "take-back-session"), [{ t: "take-back-session", id: "a" }]);
  });

  test("a failure stays until it is dismissed or tried again", async () => {
    renderApp();
    hydrate({ handoff: { deviceName: "PC-desk", failed: "PC-desk did not answer." } });
    screen.getByText("Not handed off. PC-desk did not answer.");
    assert.strictEqual((screen.getByLabelText("Message") as HTMLTextAreaElement).disabled, false);
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    assert.strictEqual(posted().some((m) => m.t === "request-handoff-panel"), true);
    await userEvent.keyboard("{Escape}");
    await userEvent.click(await screen.findByRole("button", { name: "Dismiss" }));
    assert.strictEqual(posted().some((m) => m.t === "dismiss-handoff"), true);
  });

  test("once it is there, this computer may be closed, and the header names the machine", () => {
    renderApp();
    hydrate({ remote: remote(), status: "running" });
    screen.getByText("Running on PC-desk. You can close this computer.");
    screen.getByTitle("On PC-desk");
  });

  test("it is counted when it finishes or needs an answer, with or without a pane", async () => {
    renderApp();
    hydrate({ remote: remote(), finishedAt: 5 }, false);
    screen.getByRole("button", { name: /finished: go to it/ });
    hydrate({ remote: remote(), status: "awaiting-approval" }, false);
    await userEvent.click(screen.getByRole("button", { name: /needs you: go to it/ }));
    assert.strictEqual(posted().some((m) => m.t === "focus-session" && m.id === "a"), true);
  });

  test("it is not counted as needing an answer while no answer can reach it", () => {
    renderApp();
    hydrate({ remote: remote({ reach: "closed" }), status: "awaiting-approval" }, false);
    assert.strictEqual(screen.queryByRole("button", { name: /needs you/ }) === null, true);
  });

  test("its sandbox is deleted from the pane's menu, after asking", async () => {
    renderApp();
    hydrate({ remote: remote({ deviceName: "Boat", inSandbox: true }) });
    await userEvent.click(screen.getByLabelText("More pane actions for Session a"));
    await userEvent.click(await screen.findByRole("menuitem", { name: /Delete sandbox/ }));
    await screen.findByText(/Code you have not moved back is lost/);
    await userEvent.click(screen.getByRole("button", { name: "Delete sandbox" }));
    assert.deepStrictEqual(posted().filter((m) => m.t === "sync-sandbox"), [{ t: "sync-sandbox", sandbox: "d", act: "delete" }]);
    assert.strictEqual(screen.queryByRole("dialog") === null, true);
  });

  test("before it is deleted by its provider the pane offers to keep it or move back", async () => {
    renderApp();
    hydrate({ remote: remote({ deviceName: "Boat", inSandbox: true, online: false, reach: "stopped", sandbox: { expiresAt: Date.now() + 3_600_000 } }) });
    screen.getByText(/Boat may delete this sandbox/);
    screen.getByRole("button", { name: "Move back" });
    await userEvent.click(screen.getByRole("button", { name: "Keep longer" }));
    assert.deepStrictEqual(posted().filter((m) => m.t === "sync-sandbox"), [{ t: "sync-sandbox", sandbox: "d", act: "keep" }]);
  });

  test("once it is gone the pane offers to take the session over", async () => {
    renderApp();
    hydrate({ remote: remote({ deviceName: "Boat", inSandbox: true, online: false, reach: "offline", sandbox: { gone: true } }) });
    assert.strictEqual(screen.getAllByText(/sandbox is gone/).length, 1);
    await userEvent.click(screen.getByRole("button", { name: "Take over…" }));
    assert.deepStrictEqual(posted().filter((m) => m.t === "request-move-panel"), [{ t: "request-move-panel", id: "a" }]);
  });
});
