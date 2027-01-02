import * as assert from 'node:assert';
import { suite, test } from 'mocha';
import { initialChoice, moveDialogView, moveDoneMessage, moveMessage, reduceMove } from '../../client-core/sync/move-dialog';
import type { MovePanel } from '../../protocol/messages';
import { initialHistoryState, reduceHistory } from '../../history/reducer';
import { initialState, reduce } from '../../client-core/reducer';

const at = (h: number, m: number) => new Date(2026, 10, 27, h, m).getTime();
const panel = (over: Partial<MovePanel> = {}): MovePanel => ({
  id: 'r1', mode: 'move', checkouts: [
    { root: '/w/repo', branch: 'main', main: true },
    { root: '/w/repo/.worktrees/feat-x', branch: 'feat/x', main: false },
  ], defaultRoot: '/w/repo', branch: 'main', thread: 'restored', ownerName: 'PC-desk', lastSeenAt: at(14, 32), ...over,
});
const view = (p: MovePanel, extra: Partial<Parameters<typeof moveDialogView>[0]> = {}) =>
  moveDialogView({ panel: p, choice: initialChoice(p), name: 'fixer', running: false, now: at(18, 0), ...extra });

suite('move dialog view', () => {
  test('a move names the session, lists checkouts by folder and branch, and says the thread comes along', () => {
    const v = view(panel());
    assert.strictEqual(v.title, 'Move "fixer" here');
    assert.deepStrictEqual(v.lines, ['The agent thread comes along.']);
    assert.deepStrictEqual(v.options.map((o) => [o.label, o.detail]), [['repo · main', '/w/repo'], ['feat-x · feat/x', '/w/repo/.worktrees/feat-x']]);
    assert.strictEqual(v.selected, 'root:/w/repo');
    assert.deepStrictEqual(v.action, { label: 'Move here', disabled: false, kind: 'move' });
    assert.strictEqual(v.checkbox, undefined);
  });

  test('a running session offers to stop its turn on the owner', () => {
    assert.strictEqual(view(panel(), { running: true }).checkbox, 'Stop the running turn on PC-desk');
  });

  test('no checkout on the branch offers a new worktree, chosen by default', () => {
    const p = panel({ branch: 'feat/y', defaultRoot: undefined, thread: 'restarted' });
    const v = view(p);
    assert.strictEqual(v.options.at(-1)?.label, 'New worktree for feat/y');
    assert.strictEqual(v.selected, 'worktree:feat/y');
    assert.deepStrictEqual(v.lines, ['The agent restarts from the transcript; earlier tool output is not in its context.']);
    assert.deepStrictEqual(initialChoice(p), { createWorktree: 'feat/y', cancelTurn: false });
  });

  test('a take over warns apart from the neutral lines: when the owner was last seen and what is lost', () => {
    const v = view(panel({ mode: 'take-over' }));
    assert.strictEqual(v.title, 'Take over "fixer"');
    assert.deepStrictEqual(v.lines, ['The agent thread comes along.']);
    assert.strictEqual(v.warning, "PC-desk was last seen 14:32 (3 h ago). A turn it was running is lost, and code it didn't push isn't here.");
    assert.deepStrictEqual(v.action, { label: 'Take over anyway', disabled: false, kind: 'take-over' });
    const older = view(panel({ mode: 'take-over', lastSeenAt: new Date(2026, 10, 25, 9, 5).getTime() }));
    assert.strictEqual(older.warning?.startsWith('PC-desk was last seen 2026-11-25 09:05 (2 days ago).'), true);
    assert.strictEqual(view(panel()).warning, undefined);
  });

  test('a sandbox that could not be started is tried again, or its session taken over, with what that leaves there', () => {
    const p = panel({ stopped: true, sandbox: true, startFailed: { reason: 'Boat: no credit left.', takeOver: true } });
    const v = view(p);
    assert.deepStrictEqual([v.action.label, v.instead], ['Move here', 'Take over']);
    assert.match(v.warning!, /could not be started\. Boat: no credit left\. Taking over goes on here without the sandbox, which is kept/);
    assert.match(view(p, { status: { state: 'failed', reason: 'Boat: no credit left.' } }).warning!, /^Taking over/);
    assert.strictEqual(view(p, { status: { state: 'waiting', step: 'wake' } }).warning, undefined);
    assert.deepStrictEqual([moveMessage(p, initialChoice(p))?.t, moveMessage(p, initialChoice(p), true)?.t], ['move-session', 'take-over-session']);
    assert.strictEqual(view(p, { status: { state: 'waiting', step: 'wake' } }).instead, undefined);
    assert.strictEqual(view(panel({ stopped: true, startFailed: { reason: 'x.' } })).instead, undefined);
  });

  test('a session that left from here goes back to its folder, with nothing to pick', () => {
    const p = panel({ back: { root: '/w/repo' }, branch: 'feat/y', defaultRoot: undefined, carries: true });
    const v = view(p);
    assert.deepStrictEqual([v.title, v.options, v.action], ['Move "fixer" back here', [], { label: 'Move back', disabled: false, kind: 'move' }]);
    assert.deepStrictEqual(v.lines, ['The agent thread comes along.', 'The code goes back into repo if nothing changed there. Otherwise it gets a new worktree.']);
    assert.deepStrictEqual(moveMessage(p, initialChoice(p)), { t: 'move-session', id: 'r1', target: { root: '/w/repo' }, cancelTurn: false });
    assert.strictEqual(view(p, { status: { state: 'waiting', step: 'code' } }).progress, 'Step 3 of 5 · Unpacking the code…');
    assert.strictEqual(view(panel({ back: { root: '/w/repo', blocked: 'files in repo have changed since' } })).lines[1], 'The code gets a new worktree: files in repo have changed since.');
    assert.strictEqual(moveDoneMessage(p, 'fixer'), 'Moved "fixer" back here from PC-desk');
  });

  test('moving out of a sandbox made here says what goes with it', () => {
    const at = (over: object) => moveDialogView({ panel: panel({ sandbox: true, back: { root: '/w/repo' }, ...over }), choice: { root: '/w/repo', cancelTurn: false }, name: 'n', running: false }).lines.join(' ');
    assert.match(at({}), /The sandbox is then deleted, with files git ignores and whatever is outside its repositories\./);
    assert.doesNotMatch(at({ mode: 'take-over' }), /then deleted/);
  });

  test('taking one over that left from here says what stays behind', () => {
    const v = view(panel({ mode: 'take-over', back: { root: '/w/repo' } }));
    assert.deepStrictEqual([v.options, v.lines, v.action.label], [[], ['The agent thread comes along.'], 'Take over anyway']);
    assert.match(v.warning ?? '', /Changes made on PC-desk that were not pushed are not here\. repo is as you left it\.$/);
  });

  test('done names what happened and where from', () => {
    assert.strictEqual(moveDoneMessage(panel(), 'fixer'), 'Moved "fixer" here from PC-desk');
    assert.strictEqual(moveDoneMessage(panel({ mode: 'take-over' }), 'fixer'), 'Took over "fixer" from PC-desk');
  });

  test('an unavailable move shows only its reason and Close', () => {
    const v = view(panel({ mode: 'unavailable', reason: 'PC-desk is offline.' }));
    assert.deepStrictEqual([v.title, v.lines, v.options.length, v.action.kind], ['Can\'t move "fixer"', ['PC-desk is offline.'], 0, 'close']);
  });

  test('progress counts the steps and replaces the action, and a failure offers to try again', () => {
    const p = panel();
    const steps = { reply: 'Step 1 of 4 · Waiting for PC-desk to hand it over…', transcript: 'Step 2 of 4 · Copying the transcript…', thread: 'Step 3 of 4 · Restoring the agent…', claim: 'Step 4 of 4 · Claiming the session…' } as const;
    for (const [step, text] of Object.entries(steps)) {
      const v = view(p, { status: { state: 'waiting', step: step as keyof typeof steps } });
      assert.deepStrictEqual([v.progress, v.action], [text, { label: 'Moving…', disabled: true, kind: 'move' }]);
    }
    const take = view(panel({ mode: 'take-over' }), { status: { state: 'waiting', step: 'claim' } });
    assert.deepStrictEqual([take.progress, take.action.label], ['Step 2 of 2 · Claiming the session…', 'Taking over…']);
    const failed = view(p, { status: { state: 'failed', reason: 'nope' } });
    assert.deepStrictEqual([failed.error, failed.action], ['nope', { label: 'Try again', disabled: false, kind: 'move' }]);
  });

  test('an owner that can send its code is said to, and unpacking it is a step', () => {
    const p = panel({ carries: true });
    assert.strictEqual(view(p).lines[1], "Work that isn't pushed on PC-desk comes too, in a new worktree instead of the checkout picked here.");
    assert.strictEqual(view(p, { status: { state: 'waiting', step: 'code' } }).progress, 'Step 3 of 5 · Unpacking the code in a new worktree…');
    assert.strictEqual(view(panel(), { status: { state: 'waiting', step: 'claim' } }).progress, 'Step 4 of 4 · Claiming the session…');
  });

  test('the message follows the choice, and unavailable sends nothing', () => {
    assert.deepStrictEqual(moveMessage(panel(), { root: '/w/repo', cancelTurn: true }), { t: 'move-session', id: 'r1', target: { root: '/w/repo' }, cancelTurn: true });
    assert.deepStrictEqual(moveMessage(panel({ mode: 'take-over' }), { createWorktree: 'feat/x', cancelTurn: false }), { t: 'take-over-session', id: 'r1', target: { createWorktree: 'feat/x' } });
    assert.strictEqual(moveMessage(panel({ mode: 'unavailable' }), { root: '/w', cancelTurn: false }), undefined);
  });

  test('statuses for another session are ignored, and a new attempt clears the old failure', () => {
    let slice = reduceMove(undefined, { t: 'move-panel', panel: panel() });
    slice = reduceMove(slice, { t: 'move-status', id: 'other', status: { state: 'failed', reason: 'x' } });
    assert.strictEqual(slice?.status, undefined);
    slice = reduceMove(slice, { t: 'move-status', id: 'r1', status: { state: 'failed', reason: 'busy' } });
    slice = reduceMove(slice, { t: 'move-status', id: 'r1', status: { state: 'waiting', step: 'reply' } });
    assert.deepStrictEqual(slice?.status, { state: 'waiting', step: 'reply' });
    assert.strictEqual(reduceMove(slice, { t: 'move-panel', panel: panel({ id: 'r2' }) })?.status, undefined);
  });

  test('both clients keep the dialog slice from genuine host messages', () => {
    const msgs = [{ t: 'move-panel', panel: panel() }, { t: 'move-status', id: 'r1', status: { state: 'waiting', step: 'claim' } }] as const;
    const history = msgs.reduce((s, m) => reduceHistory(s, m), initialHistoryState);
    const client = msgs.reduce((s, m) => reduce(s, m), initialState);
    assert.deepStrictEqual(history.move?.status, { state: 'waiting', step: 'claim' });
    assert.deepStrictEqual(client.move?.status, { state: 'waiting', step: 'claim' });
  });

  test('reopening the dialog mid-move keeps it in progress; after a failure it starts clean', () => {
    let slice = reduceMove(undefined, { t: 'move-panel', panel: panel() });
    slice = reduceMove(slice, { t: 'move-status', id: 'r1', status: { state: 'waiting', step: 'transcript' } });
    slice = reduceMove(slice, { t: 'move-panel', panel: panel() });
    assert.deepStrictEqual(slice?.status, { state: 'waiting', step: 'transcript' });
    slice = reduceMove(slice, { t: 'move-status', id: 'r1', status: { state: 'failed', reason: 'x' } });
    assert.strictEqual(reduceMove(slice, { t: 'move-panel', panel: panel() })?.status, undefined);
  });
});
