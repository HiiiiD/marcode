import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import * as assert from "assert";
import { catalog, layoutOf, permission, snapshot, summary } from "../fixtures/protocol";
import { posted, renderApp, sendFromHost } from "./harness";

export function hydrate(over = {}) {
  sendFromHost({
    t: "hydrate",
    sessions: [summary("a", over)],
    layout: layoutOf(["a"]),
    snapshots: [snapshot("a", over)],
    catalog: catalog(),
    unavailable: [],
    usage: {},
  });
}

/** Two sessions in the roster, both open in their own pane. */
function hydrateTwoPanes() {
  sendFromHost({
    t: "hydrate",
    sessions: [summary("a"), summary("b")],
    layout: layoutOf(["a", "b"]),
    snapshots: [snapshot("a"), snapshot("b")],
    catalog: catalog(),
    unavailable: [],
    usage: {},
  });
}

suite("SessionHeader status", () => {
  test("status is announced as text, not colour alone", () => {
    renderApp();
    hydrate();
    sendFromHost({ t: "session-status", id: "a", status: "awaiting-approval" });

    const live = screen.getByText("Needs you");
    assert.strictEqual(live.closest("[aria-live]")?.getAttribute("aria-live"), "polite");
  });

  test("awaiting-approval and error read differently", () => {
    renderApp();
    hydrate();
    sendFromHost({ t: "session-status", id: "a", status: "error" });
    screen.getByText("Failed");
    assert.strictEqual(screen.queryByText("Needs you") === null, true);
  });

  test("the roster trigger counts sessions that need the user", () => {
    renderApp();
    hydrate();
    sendFromHost({ t: "session-status", id: "a", status: "awaiting-approval" });

    screen.getByRole("button", { name: /needs you: go to it/ });
  });

  test("only the header badge is a live region, not the roster count", () => {
    renderApp();
    hydrate();
    sendFromHost({ t: "session-status", id: "a", status: "awaiting-approval" });

    const badge = screen.getByText("Needs you");
    assert.strictEqual(badge.closest("[aria-live]")?.getAttribute("aria-live"), "polite");

    const rosterCount = screen.getByRole("button", { name: /needs you: go to it/ });
    assert.strictEqual(rosterCount.closest("[aria-live]") === null, true);
  });

  // A parent whose own turn ended while hosted nested children still work is not idle.
  test("an idle parent with nested children running reads Working", () => {
    renderApp();
    hydrate();
    assert.strictEqual(screen.queryByText("Working") === null, true);
    sendFromHost({ t: "sessions-changed", sessions: [summary("a", { subagents: { running: 1, awaitingApproval: 0 } })] });
    screen.getByText("Working");

    sendFromHost({ t: "sessions-changed", sessions: [summary("a")] });
    assert.strictEqual(screen.queryByText("Working") === null, true);
  });

  test("a nested child waiting on approval counts toward the roster's needs-you", () => {
    renderApp();
    hydrate();
    sendFromHost({ t: "sessions-changed", sessions: [summary("a", { subagents: { running: 1, awaitingApproval: 1 } })] });
    screen.getByRole("button", { name: /needs you: go to it/ });
  });

  test("the bypass badge is a live region mounted before it has anything to say", () => {
    renderApp();
    hydrate({ permissionMode: "default" });

    // Mounted with `role="status"` (implicit aria-live="polite") from the
    // very first render, empty, rather than only once bypass is chosen — a
    // live region created with its announcement text already inside it is
    // typically not announced by assistive tech.
    // The composer mounts a named live region of its own for attachment
    // errors, on the same pre-mounted-and-empty principle. This badge is the
    // unnamed one.
    const badgeOf = () => screen.getAllByRole("status")
      .find((el) => el.getAttribute("aria-label") === null);
    assert.strictEqual(badgeOf()?.textContent, "");

    sendFromHost({ t: "sessions-changed", sessions: [summary("a", { permissionMode: "bypass" })] });
    assert.strictEqual(badgeOf()?.textContent, "Bypassing permissions");
  });

  test("the folder is named only for a session that runs somewhere other than the roster's usual one", () => {
    renderApp();
    sendFromHost({
      t: "hydrate",
      sessions: [summary("a", { cwd: "/repos/app" }), summary("b", { cwd: "/repos/app" }), summary("c", { cwd: "/repos/app-worktree" })],
      layout: layoutOf(["a", "c"]),
      snapshots: [snapshot("a", { cwd: "/repos/app" }), snapshot("c", { cwd: "/repos/app-worktree" })],
      catalog: catalog(),
      unavailable: [],
      usage: {},
    });

    assert.strictEqual(screen.queryByText("app") === null, true);
    assert.strictEqual(screen.getByText("app-worktree").getAttribute("title"), "/repos/app-worktree");
  });

  test("the title wins the space contest, not the model label", () => {
    renderApp();
    hydrate();

    const title = screen.getByTitle("Session a");
    assert.ok(title.className.includes("truncate"));
    const model = screen.getByLabelText("Model");
    assert.ok(model.className.includes("truncate"), "the model control must be able to shrink too");
  });

  test("a generated name stays visible once the session has a title, so it can be addressed", () => {
    renderApp();
    hydrate({ name: "claude-ab12cd34", title: "Fix the login redirect" });

    assert.strictEqual(screen.getByRole("heading", { level: 2 }).textContent, "claude-ab12cd34");
    assert.strictEqual(screen.getByTitle(/Fix the login redirect/).textContent, "claude-ab12cd34");
  });

  test("the provider word is not in the header: the name and the composer already say it", () => {
    renderApp();
    sendFromHost({
      t: "hydrate",
      sessions: [summary("a")],
      layout: layoutOf(["a"]),
      snapshots: [snapshot("a")],
      catalog: [...catalog(), { id: "other", displayName: "Other", models: [], permissionModes: [] }],
      unavailable: [],
      usage: {},
    });

    const header = screen.getByRole("heading", { level: 2 }).parentElement!;
    assert.strictEqual(header.textContent!.includes("Fake"), false);
  });

  test("a provider mark shows before the name with more than one provider, and an instance icon replaces the kind logo", () => {
    renderApp();
    sendFromHost({
      t: "hydrate",
      sessions: [summary("a", { providerId: "claude-work" })],
      layout: layoutOf(["a"]),
      snapshots: [snapshot("a", { providerId: "claude-work" })],
      catalog: [
        ...catalog(),
        { id: "claude-work", displayName: "Claude (work)", models: [], permissionModes: [], icon: { text: "W", color: "#2f81f7" } },
      ],
      unavailable: [],
      usage: {},
    });

    const header = screen.getByRole("heading", { level: 2 }).parentElement!;
    const mark = header.querySelector('[title="Claude (work)"]');
    assert.strictEqual(mark !== null && mark.textContent === "W", true);
  });

  suite("tint and the working line", () => {
    const headerOf = () => screen.getByRole("heading", { level: 2 }).parentElement!;
    const hydrateWith = (status: "idle" | "running" | "awaiting-approval", withPermission = false) => {
      renderApp();
      const item = permission({ requestId: "r1" });
      sendFromHost({
        t: "hydrate",
        sessions: [summary("a", { status })],
        layout: layoutOf(["a"]),
        snapshots: [snapshot("a", {
          status,
          ...(withPermission ? { items: [item], pending: [{ requestId: "r1", tool: item.tool }] } : {}),
        })],
        catalog: catalog(),
        unavailable: [],
        usage: {},
      });
    };

    test("an idle pane is not tinted and draws no working line", () => {
      hydrateWith("idle");
      assert.strictEqual(headerOf().className.includes("bg-attention") || headerOf().className.includes("bg-primary/10"), false);
      assert.strictEqual(headerOf().querySelector('[class*="animate-working-line"]') === null, true);
    });

    test("a working pane draws no moving line and stays untinted", () => {
      hydrateWith("running");
      assert.strictEqual(headerOf().querySelector('[class*="animate-working-line"]') === null, true);
      assert.strictEqual(headerOf().className.includes("bg-attention"), false);
    });

    test("a pending permission tints the header amber", () => {
      hydrateWith("awaiting-approval", true);
      assert.strictEqual(headerOf().className.includes("bg-attention/10"), true);
    });
  });

  test("the name is plain text until the pencil is clicked", () => {
    renderApp();
    hydrate();

    assert.strictEqual(screen.queryByLabelText("Session name for Session a") === null, true);
    screen.getByTitle("Session a");
  });

  test("clicking the pencil, editing the name and pressing Enter posts rename-session", async () => {
    renderApp();
    hydrate();

    await userEvent.click(screen.getByLabelText("Rename Session a"));
    const input = screen.getByLabelText("Session name for Session a");
    await userEvent.clear(input);
    await userEvent.type(input, "renamed-a{Enter}");

    assert.ok(posted().some((m) => m.t === "rename-session" && m.id === "a" && m.name === "renamed-a"));
    // Back to plain text — Enter closes the editor, it doesn't just commit.
    assert.strictEqual(screen.queryByLabelText("Session name for Session a") === null, true);
  });

  test("pressing Escape in the header's name field reverts without posting", async () => {
    renderApp();
    hydrate();

    await userEvent.click(screen.getByLabelText("Rename Session a"));
    const input = screen.getByLabelText("Session name for Session a");
    await userEvent.clear(input);
    await userEvent.type(input, "abandoned{Escape}");

    assert.strictEqual(posted().some((m) => m.t === "rename-session"), false);
    assert.strictEqual(screen.queryByLabelText("Session name for Session a") === null, true);
    screen.getByTitle("Session a");
  });

  test("the pane X removes the pane and its slot without closing the session", async () => {
    renderApp();
    hydrateTwoPanes();

    await userEvent.click(screen.getByLabelText("Hide Session a from the split"));

    const layouts = posted().filter((m) => m.t === "set-layout");
    const finalLayout = layouts.at(-1)!.layout;
    const paneIds = finalLayout.root.kind === "split"
      ? finalLayout.root.children.map((child) => child.kind === "leaf" ? child.sessionId : null)
      : [finalLayout.root.sessionId];
    assert.deepStrictEqual(paneIds, ["b"]);
    assert.ok(
      !posted().some((m) => m.t === "close-session"),
      "X means hide; hiding is what makes a session indexable",
    );
  });

  test("Replace opens a confirm dialog instead of posting immediately", async () => {
    renderApp();
    hydrate();

    await userEvent.click(screen.getByRole("button", { name: "Replace Session a" }));

    assert.strictEqual(posted().some((m) => m.t === "replace-session"), false);
    screen.getByRole("button", { name: "Replace" });
    // The copy must describe what actually happens: replaceSession only
    // swaps the pane's leaf — the old session is never closed or removed,
    // just hidden from the split, same as unchecking its roster row.
    assert.ok(screen.getByText(/isn.t closed — it stays/i));
    assert.strictEqual(screen.queryByText(/transcript is gone for good/i) !== null, false);
  });

  test("cancelling the Replace confirm dialog posts nothing", async () => {
    renderApp();
    hydrate();

    await userEvent.click(screen.getByRole("button", { name: "Replace Session a" }));
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

    assert.strictEqual(posted().some((m) => m.t === "replace-session"), false);
    assert.strictEqual(screen.queryByRole("button", { name: "Replace" }) === null, true);
  });

  test("confirming Replace posts replace-session for this pane's session", async () => {
    renderApp();
    hydrate();

    await userEvent.click(screen.getByRole("button", { name: "Replace Session a" }));
    await userEvent.click(screen.getByRole("button", { name: "Replace" }));

    assert.deepStrictEqual(posted().filter((m) => m.t === "replace-session"), [{ t: "replace-session", id: "a" }]);
  });

  test("the drag grip has a tooltip explaining what it does", async () => {
    renderApp();
    hydrate();

    const grip = screen.getByLabelText("Drag Session a to split or reassign a pane");
    await userEvent.hover(grip);
    await screen.findByText(
      "Drag Session a to split or reassign a pane",
      {},
      { timeout: 2000 },
    );
  });
});

suite("SessionHeader pin", () => {
  test("pinning posts set-pinned and the control flips once the host echoes it", async () => {
    renderApp();
    hydrate();

    await userEvent.click(screen.getByRole("button", { name: "Pin Session a" }));
    assert.deepStrictEqual(posted().filter((m) => m.t === "set-pinned"), [
      { t: "set-pinned", id: "a", pinned: true },
    ]);

    sendFromHost({ t: "sessions-changed", sessions: [summary("a", { pinned: true })] });
    await userEvent.click(screen.getByRole("button", { name: "Unpin Session a" }));
    assert.deepStrictEqual(posted().filter((m) => m.t === "set-pinned").at(-1), {
      t: "set-pinned", id: "a", pinned: false,
    });
  });

  test("a pinned session's header offers Unpin from the start", () => {
    renderApp();
    hydrate({ pinned: true });
    assert.strictEqual(screen.queryByRole("button", { name: "Pin Session a" }) === null, true);
    screen.getByRole("button", { name: "Unpin Session a" });
  });
});

suite("SessionHeader hosted subagents", () => {
  test("names how many are running and how many wait on the user", () => {
    renderApp();
    hydrate({ subagents: { running: 2, awaitingApproval: 1 } });
    screen.getByText("2 subagents");
    screen.getByText("1 needs approval");
  });

  test("a single quiet subagent is singular and says nothing about approval", () => {
    renderApp();
    hydrate({ subagents: { running: 1, awaitingApproval: 0 } });
    screen.getByText("1 subagent");
    assert.strictEqual(screen.queryAllByText(/needs approval/).length, 0);
  });

  test("a session with no hosted subagents shows nothing", () => {
    renderApp();
    hydrate();
    assert.strictEqual(screen.queryAllByText(/subagent/).length, 0);
  });

  test("the count follows the host", () => {
    renderApp();
    hydrate({ subagents: { running: 1, awaitingApproval: 0 } });
    sendFromHost({ t: "sessions-changed", sessions: [summary("a")] });
    assert.strictEqual(screen.queryAllByText(/subagent/).length, 0);
  });
});
