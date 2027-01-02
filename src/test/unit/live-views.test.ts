import * as assert from 'node:assert';
import { suite, test } from 'mocha';
import { LiveViews } from '../../host/sync/live-views';

suite('watching sessions of other devices', () => {
  test('an old server is asked again when its time is up, however many panes there are', async () => {
    let asked = 0;
    const views = new LiveViews({
      watch: async () => { asked++; return 'old'; }, wanted: () => 'd', emit: () => {}, ready: () => true, againMs: 1, oldMs: 60,
    });
    views.attach('a', async () => []);
    await new Promise((r) => setTimeout(r, 30));
    views.attach('b', async () => []);
    await new Promise((r) => setTimeout(r, 400));
    views.dispose();
    assert.ok(asked >= 3, String(asked));
  });
});
