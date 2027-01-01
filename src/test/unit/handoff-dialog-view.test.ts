import * as assert from 'node:assert';
import { suite, test } from 'mocha';
import {
  canHandOff, handedOffNotice, handoffDialogView, handoffMessage, handoffStrip, isLeaving, type HandoffChoice,
} from '../../client-core/sync/handoff-dialog';
import type { HandoffPanel, SessionState } from '../../protocol/messages';

const panel = (over: Partial<HandoffPanel> = {}): HandoffPanel => ({
  id: 's1', branch: 'main', unpushed: 2, files: 1, machines: [{ id: 'desk', name: 'PC-desk' }, { id: 'old', name: 'Tower', refusal: 'is offline' }], ...over,
});
const choice = (over: Partial<HandoffChoice> = {}): HandoffChoice => ({ prompt: '', cancelTurn: false, ...over });
const view = (p: HandoffPanel, c = choice(), running = false) => handoffDialogView({ panel: p, choice: c, name: 'fix', running });
const remote = (over: Partial<NonNullable<SessionState['remote']>> = {}) => ({ deviceId: 'd', deviceName: 'PC-desk', online: true, lastSeenAt: 1, relCwd: '.', handedOff: true as const, ...over });

suite('the handoff dialog', () => {
  test('says what goes and what stays', () => {
    assert.deepStrictEqual(view(panel()).lines, [
      'The conversation goes, with 2 commits not pushed yet and 1 uncommitted file on main.',
      "Every change in this checkout goes, other sessions' too. Your files here stay as they are.",
      'Ignored files such as .env stay here. The work continues there in a new worktree.',
    ]);
    assert.strictEqual(view(panel({ unpushed: 0, files: 0 })).lines[0], 'The conversation goes. The code on main is already pushed.');
    assert.strictEqual(view(panel({ unpushed: 1, files: 0, branch: undefined })).lines[0], 'The conversation goes, with 1 commit not pushed yet.');
  });

  test('picks the only machine that can take it, never one that refuses', () => {
    assert.deepStrictEqual([view(panel()).selected, view(panel()).action.disabled], ['desk', false]);
    const two = panel({ machines: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }] });
    assert.deepStrictEqual([view(two).selected, view(two).action.disabled], [undefined, true]);
    assert.strictEqual(view(two, choice({ deviceId: 'b' })).selected, 'b');
    // It went offline while the dialog was open.
    const gone = panel({ machines: [{ id: 'a', name: 'A', refusal: 'is offline' }, { id: 'b', name: 'B' }] });
    assert.deepStrictEqual([view(gone, choice({ deviceId: 'a' })).selected, handoffMessage(gone, choice({ deviceId: 'a' }))], [undefined, undefined]);
  });

  test('sends the message as typed, without its outer blanks', () => {
    assert.deepStrictEqual(handoffMessage(panel(), choice({ prompt: '  finish it\n', cancelTurn: true })), { t: 'hand-off', id: 's1', deviceId: 'desk', prompt: 'finish it', cancelTurn: true });
  });

  test('a machine says what to know about it once it is chosen', () => {
    const p = panel({ machines: [{ id: 'desk', name: 'PC-desk' }, { id: 'new:boat', name: 'New sandbox on Boat', note: 'It can read everything.' }] });
    const notes = (deviceId: string) => view(p, choice({ deviceId })).machines.map((m) => m.note);
    assert.deepStrictEqual([notes('new:boat'), notes('desk')], [[undefined, 'It can read everything.'], [undefined, undefined]]);
  });

  test('a running turn can be stopped rather than waited for', () => {
    assert.strictEqual(view(panel(), choice(), true).checkbox, 'Stop the running turn instead of waiting for it');
    assert.strictEqual(view(panel()).checkbox, undefined);
  });

  test('what stops it is said, and nothing can be sent', () => {
    const v = view(panel({ blocked: 'Its subagents are still running.' }), choice(), true);
    assert.deepStrictEqual([v.blocked, v.lines, v.action.disabled, v.checkbox], ['Its subagents are still running.', [], true, undefined]);
    assert.strictEqual(handoffMessage(panel({ blocked: 'x' }), choice()), undefined);
  });

  test('without sync or another machine it says what to do', () => {
    const v = view(panel({ setup: true, machines: [] }));
    assert.deepStrictEqual([v.setup, v.action], [true, { label: 'Set up sync', disabled: false }]);
    const alone = view(panel({ machines: [] }));
    assert.deepStrictEqual([alone.empty, alone.setup, alone.action], ['No other machine is paired yet.', true, { label: 'Open Sync', disabled: false }]);
  });
});

suite('a handoff on its session', () => {
  test('a machine that is only being made says what it is at, and can be called off', () => {
    assert.deepStrictEqual(handoffStrip({ deviceName: 'New sandbox on Boat', step: 'setup', detail: 'installing Marcode' }),
      { text: 'New sandbox on Boat: installing Marcode… Keep this computer on.', canCancel: true });
  });

  test('a stranded session says who has it and offers to take it back', () => {
    assert.deepStrictEqual(handoffStrip({ deviceName: 'PC-desk', stranded: true, lastSeenAt: 1 }), {
      text: 'PC-desk took this session, then went offline before its work arrived here.', failed: true, takeBack: true,
    });
    assert.strictEqual(handoffStrip({ stranded: true }).text, 'The machine that took this session is no longer paired, and its work never arrived here.');
    assert.strictEqual(handoffStrip({ deviceName: 'PC-desk', stranded: true, lastSeenAt: 1, error: 'The sync server cannot be reached.' }).text, 'Not taken back. The sync server cannot be reached.');
    assert.strictEqual(canHandOff({ handoff: { stranded: true } }), false);
  });

  test('each step has its words; only an offer can be called off', () => {
    const at = (step: 'offer' | 'turn' | 'code' | 'landing') => handoffStrip({ deviceName: 'PC-desk', step });
    assert.deepStrictEqual([at('offer').canCancel, at('turn').canCancel, at('code').canCancel, at('landing').canCancel], [true, undefined, undefined, undefined]);
    assert.strictEqual(at('landing').text, 'PC-desk is taking over. Keep this computer on.');
    assert.deepStrictEqual(handoffStrip({ deviceName: 'PC-desk', failed: 'PC-desk did not answer.' }), { text: 'Not handed off. PC-desk did not answer.', failed: true });
  });

  test('nothing more is taken once its code is on the way', () => {
    assert.deepStrictEqual((['offer', 'turn', 'code', 'landing'] as const).map((step) => isLeaving({ handoff: { deviceName: 'x', step } })), [false, false, true, true]);
    assert.strictEqual(isLeaving({ handoff: { deviceName: 'x', failed: 'no' } }), false);
    assert.strictEqual(isLeaving({ handoff: { deviceName: 'x', stranded: true } }), true);
  });

  test('this computer may be closed only once the other one has it', () => {
    assert.strictEqual(handedOffNotice({ status: 'running', handoff: { deviceName: 'x', step: 'landing' } } as never), undefined);
    assert.strictEqual(handedOffNotice({ status: 'running', remote: remote() }), 'Running on PC-desk. You can close this computer.');
    assert.strictEqual(handedOffNotice({ status: 'idle', remote: remote() }), 'Now on PC-desk. You can close this computer.');
    for (const status of ['error', 'awaiting-approval'] as const) {
      assert.strictEqual(handedOffNotice({ status, remote: remote() }), 'Now on PC-desk. You can close this computer.');
    }
    assert.strictEqual(handedOffNotice({ status: 'idle', remote: remote({ online: false }) }), undefined);
    assert.strictEqual(handedOffNotice({ status: 'idle', remote: remote({ online: false, reach: 'stopped' }) }), 'Stopped on PC-desk. Writing here starts it again.');
    assert.strictEqual(handedOffNotice({ status: 'idle', remote: remote({ online: false, reach: 'stopped', lost: true }) }), 'PC-desk cannot be reached right now. Writing here starts it if that is needed.');
    assert.strictEqual(handedOffNotice({ status: 'idle', remote: remote({ handedOff: undefined }) }), undefined);
  });

  test('only a session of this machine that is not already leaving can be handed off', () => {
    assert.deepStrictEqual([
      canHandOff({}), canHandOff({ remote: remote() }), canHandOff({ owner: { host: 'tui', pid: 1 } }), canHandOff({ kind: 'side' }),
      canHandOff({ handoff: { deviceName: 'x', step: 'offer' } }), canHandOff({ handoff: { deviceName: 'x', failed: 'no' } }),
    ], [true, false, false, false, false, true]);
  });
});
