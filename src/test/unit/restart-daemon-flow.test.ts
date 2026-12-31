import * as assert from 'node:assert';
import type { StopResult } from '../../daemon-client/stop-daemon';
import { runRestartDaemon, type RestartIo } from '../../host/restart-daemon-flow';

suite('restart background host flow', () => {
  const run = async (stops: StopResult[], over: Partial<RestartIo> = {}) => {
    const log: string[] = [];
    await runRestartDaemon({
      daemonEnabled: true, mode: 'daemon',
      stop: async (force) => { log.push(`stop force=${force}`); return stops.shift() as StopResult; },
      waitForNew: async () => true,
      confirm: async (detail) => { log.push(`confirm ${detail}`); return true; },
      offerReload: (m) => { log.push(`reload ${m}`); },
      info: (m) => { log.push(`info ${m}`); },
      error: (m) => { log.push(`error ${m}`); },
      ...over,
    });
    return log;
  };
  const stopped: StopResult = { kind: 'stopped', interrupted: [] };

  test('an idle daemon restarts without asking', async () => {
    assert.deepStrictEqual(await run([stopped]), ['stop force=false', 'info Background host restarted.']);
  });
  test('a busy one names its sessions, then is forced', async () => {
    assert.deepStrictEqual(await run([{ kind: 'busy', sessions: ['Fix the build'] }, stopped]), [
      'stop force=false', 'confirm Restarting interrupts a running session:\n• Fix the build', 'stop force=true',
      'info Background host restarted.',
    ]);
  });
  test('declining leaves it running', async () => {
    const log = await run([{ kind: 'busy', sessions: ['a'] }], { confirm: async () => false });
    assert.deepStrictEqual(log, ['stop force=false']);
  });
  test('a long list is cut short', async () => {
    const log = await run([{ kind: 'busy', sessions: ['1', '2', '3', '4', '5', '6', '7'] }, stopped]);
    assert.strictEqual(log[1].endsWith('• 5\n• and 2 more'), true);
  });
  test('a failed stop says why', async () => {
    assert.strictEqual((await run([{ kind: 'failed', reason: 'not responding' }]))[1], 'error Could not restart the background host: not responding.');
  });
  test('an in-process window or a lost link gets a reload offer', async () => {
    assert.strictEqual((await run([{ kind: 'not-running' }], { mode: 'in-process' }))[1].startsWith('reload '), true);
    assert.strictEqual((await run([stopped], { waitForNew: async () => false }))[1].startsWith('reload '), true);
  });
  test('a disabled daemon is never touched', async () => {
    assert.strictEqual((await run([], { daemonEnabled: false }))[0].startsWith('info '), true);
  });
});
