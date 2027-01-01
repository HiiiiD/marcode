import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import * as assert from "assert";
import type { OutgoingCommand, SessionSnapshot, SessionState } from "../../protocol/messages";
import { catalog, layoutOf, permission, snapshot, summary } from "../fixtures/protocol";
import { posted, renderApp, sendFromHost } from "./harness";

const remote = (over: Partial<NonNullable<SessionState["remote"]>> = {}) => ({
  deviceId: "d", deviceName: "PC-desk", online: true, lastSeenAt: 1, relCwd: ".", reach: "ok" as const, ...over,
});

function hydrate(over: Partial<SessionSnapshot> = {}) {
  const { items: _items, pending: _pending, ...row } = over;
  sendFromHost({
    t: "hydrate", sessions: [summary("a", { remote: remote(), ...row })], layout: layoutOf(["a"]),
    snapshots: [snapshot("a", { remote: remote(), ...over })], catalog: catalog(), unavailable: [], usage: {},
  });
}

const box = () => screen.getByLabelText("Message") as HTMLTextAreaElement;
const sentTypes = () => posted().map((m) => m.t);

suite("another device's session in the sidebar", () => {
  test("a message goes out, and the box names the device it goes to", async () => {
    renderApp();
    hydrate();
    assert.strictEqual(box().placeholder, "Message PC-desk");
    await userEvent.type(box(), "run the tests{Enter}");
    assert.deepStrictEqual(posted().filter((m) => m.t === "send"), [{ t: "send", id: "a", text: "run the tests" }]);
    assert.strictEqual(box().value, "");
  });

  test("what only works here is refused in place and the text kept", async () => {
    renderApp();
    hydrate();
    for (const text of ["!ls", "/btw why", "@handoff", "/mcp"]) {
      await userEvent.clear(box());
      await userEvent.type(box(), `${text}{Enter}`);
      screen.getByText("This only works on the device the session runs on.");
      assert.strictEqual(box().value, text);
    }
    assert.deepStrictEqual(sentTypes().filter((t) => t === "send" || t === "run-shell" || t === "start-side-chat"), []);
    await userEvent.type(box(), "x");
    assert.strictEqual(screen.queryByText("This only works on the device the session runs on.") === null, true);
  });

  test("no control offers this machine's files or commands", () => {
    renderApp();
    hydrate();
    sendFromHost({ t: "editor-context", ctx: { path: "src/a.ts", relPath: "src/a.ts" } as never });
    assert.strictEqual(screen.queryByLabelText("Attach files") === null, true);
    assert.strictEqual(screen.queryByLabelText("Skills and commands") === null, true);
    assert.strictEqual(screen.queryByLabelText(/editor context/) === null, true);
  });

  test("each way it cannot be reached is said, and the box is off", () => {
    const words: [NonNullable<SessionState["remote"]>["reach"], string][] = [
      ["offline", "PC-desk is offline. You can read this, not answer it."],
      ["closed", "PC-desk does not accept work from other devices. Turn that on there, in Sync."],
      ["old", "Update Marcode on PC-desk to answer from here."],
    ];
    renderApp();
    for (const [reach, text] of words) {
      hydrate({ remote: remote({ reach }) });
      screen.getByText(text);
      assert.strictEqual(box().disabled, true, reach);
    }
  });

  test("a device that takes no work can still be stopped; one that is too old cannot", async () => {
    renderApp();
    hydrate({ status: "running", remote: remote({ reach: "closed" }) });
    await userEvent.click(screen.getByRole("button", { name: "Stop" }));
    assert.deepStrictEqual(posted().at(-1), { t: "interrupt", id: "a" });
    hydrate({ status: "running", remote: remote({ reach: "old" }) });
    assert.strictEqual(screen.queryByRole("button", { name: "Stop" }) === null, true);
  });

  test("a waiting approval is answered here, only while the device can be reached", async () => {
    const item = permission();
    const waiting = { status: "awaiting-approval" as const, items: [item], pending: [{ requestId: item.requestId, tool: item.tool }] };
    renderApp();
    hydrate({ ...waiting, remote: remote({ reach: "closed" }) });
    assert.strictEqual((screen.getByLabelText("Allow Write (unavailable)") as HTMLButtonElement).disabled, true);
    hydrate(waiting);
    await userEvent.click(screen.getByRole("button", { name: "Allow Write" }));
    assert.deepStrictEqual(posted().at(-1), { t: "permission-decision", id: "a", requestId: "r1", decision: { allow: true } });
  });

  test("an answer that did not get through can be given again from the card", async () => {
    const item = permission();
    const waiting = { status: "awaiting-approval" as const, remote: remote() };
    renderApp();
    hydrate({ ...waiting, items: [item], pending: [{ requestId: item.requestId, tool: item.tool }] });
    const allow = () => screen.getByRole("button", { name: "Allow Write" }) as HTMLButtonElement;
    await userEvent.click(allow());
    assert.strictEqual(allow().disabled, true);
    const outgoing: OutgoingCommand[] = [{ id: "c", kind: "permission", requestId: "r1", state: "failed", reason: "PC-desk is offline." }];
    sendFromHost({ t: "sessions-changed", sessions: [summary("a", { ...waiting, outgoing })] });
    assert.strictEqual(allow().disabled, false);
  });

  test("what was sent is shown until it is confirmed, with a way out when it was not", async () => {
    renderApp();
    hydrate({
      outgoing: [
        { id: "c1", kind: "send", text: "first", state: "sending" },
        { id: "c2", kind: "send", text: "second", state: "failed", reason: "PC-desk is offline." },
        { id: "c3", kind: "stop", state: "unsure", reason: "PC-desk did not answer." },
      ],
    });
    const list = screen.getByRole("list", { name: "Sent to PC-desk" });
    const rows = within(list).getAllByRole("listitem").map((row) => row.textContent ?? "");
    assert.strictEqual(rows[0], "Sending to PC-desk: first");
    assert.match(rows[1], /^Not sent: secondPC-desk is offline\./);
    assert.match(rows[2], /^May not have arrived: Stop/);
    await userEvent.click(within(list).getByRole("button", { name: "Retry: second" }));
    await userEvent.click(within(list).getByRole("button", { name: "Discard: Stop" }));
    assert.deepStrictEqual(posted().filter((m) => m.t.endsWith("-command")), [
      { t: "retry-command", id: "a", commandId: "c2" }, { t: "discard-command", id: "a", commandId: "c3" },
    ]);
  });

  test("a provider this machine lacks does not close the box", () => {
    renderApp();
    hydrate({ providerId: "elsewhere" as never });
    assert.strictEqual(box().disabled, false);
  });

  test("missing transcript parts are still said", () => {
    renderApp();
    hydrate({ remote: remote({ gap: true }) });
    screen.getByText("Part of this transcript did not arrive.");
  });
});
