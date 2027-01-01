import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { suite, test } from 'mocha';
import { materialize } from '../../host/sync/materialize';
import { SessionMirror } from '../../host/sync/session-mirror';
import type { SessionState } from '../../protocol/messages';
import type { AgentProvider } from '../../providers/types';
import { chunkFile } from '../../sync/move-records';
import { tmpDir } from '../fixtures/git-repos';

const row = (relCwd: string, token = 'tok'): SessionState => ({
  id: 's1', providerId: 'p', model: 'm', title: 'T', name: 'n', cwd: '/src/repo', status: 'idle', permissionMode: 'default', includeEditorContext: false,
  resumeTokens: { p: token, 'p:/src/repo': token }, createdAt: 1, updatedAt: 1, remote: { deviceId: 'devA', deviceName: 'a', online: true, reach: 'ok', lastSeenAt: 1, relCwd },
} as SessionState);

suite('materialize', () => {
  test('the folder stays inside the checkout, whatever the other device says', async () => {
    const root = await tmpDir('mar-mat-');
    const outside = await tmpDir('mar-mat-out-');
    await fs.mkdir(path.join(root, 'pkg'));
    await fs.symlink(outside, path.join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    const cwd = async (rel: string) => (await materialize({ row: row(rel), root, mirrorRoot: outside, provider: undefined })).state.cwd;
    assert.deepStrictEqual(await Promise.all(['.', 'pkg', 'not/there', '../..', 'pkg/../../x', 'link', 'link/new'].map(cwd)),
      [root, path.join(root, 'pkg'), path.join(root, 'not', 'there'), root, root, root, root]);
  });

  test('a thread name that is a path is not imported', async () => {
    const root = await tmpDir('mar-mat-');
    const mirrorRoot = await tmpDir('mar-mat-mirror-');
    const mirror = new SessionMirror(mirrorRoot);
    for (const c of chunkFile({ type: 'thread-chunk', sessionId: 's1', providerId: 'p', name: 'tok.jsonl', generation: 1 }, Buffer.from('x'), 0)) { await mirror.applyMove('devA', c); }
    const asked: string[] = [];
    const provider = { id: 'p', threadScope: 'cwd', importThread: async ({ resumeToken }: { resumeToken: string }) => { asked.push(resumeToken); return { resumeToken }; } } as unknown as AgentProvider;
    for (const token of ['../../evil', 'tok']) { await materialize({ row: row('.', token), root, mirrorRoot, provider }); }
    assert.deepStrictEqual(asked, ['tok']);
  });
});
