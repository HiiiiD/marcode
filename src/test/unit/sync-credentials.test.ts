import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { suite, test } from 'mocha';
import { credentialsPath, readCredentials, removeCredentials, type SyncCredentials, updateCredentials, writeCredentials } from '../../sync/credentials';
import { tmpDir } from '../fixtures/git-repos';

const creds = (deviceId: string, epochs: number[]): SyncCredentials => ({
  server: 'https://s', deviceId, deviceName: deviceId, token: 't', keys: { privateKey: 'p', publicKey: 'q' }, syncKeys: epochs.map((epoch) => ({ epoch, key: `k${epoch}` })),
});

suite('sync credentials', () => {
  test('many writers at once leave one whole file and nothing else', async () => {
    const home = await tmpDir('mar-creds-');
    await Promise.all(Array.from({ length: 20 }, (_, i) => writeCredentials(home, creds(`d${i}`, [1]))));
    assert.match((await readCredentials(home))?.deviceId ?? '', /^d\d+$/);
    assert.deepStrictEqual(await fs.readdir(path.dirname(credentialsPath(home))), ['credentials.json']);
  });

  test('a late answer never undoes what happened meanwhile', async () => {
    const home = await tmpDir('mar-creds-');
    await writeCredentials(home, creds('d1', [1, 2]));
    await updateCredentials(home, creds('d1', [1, 3]));
    assert.deepStrictEqual((await readCredentials(home))?.syncKeys.map((k) => k.epoch), [1, 2, 3]);
    await writeCredentials(home, creds('d2', [1]));
    await updateCredentials(home, creds('d1', [1, 4]));
    assert.deepStrictEqual(await readCredentials(home), creds('d2', [1]));
    await removeCredentials(home);
    await updateCredentials(home, creds('d1', [1, 4]));
    assert.strictEqual(await readCredentials(home), undefined);
  });
});
