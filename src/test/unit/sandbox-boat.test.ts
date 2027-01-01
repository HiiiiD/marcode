import * as assert from 'node:assert';
import { suite, test } from 'mocha';
import { BoatApi, type BoatMachine } from '../../sandbox/boat/boat-api';
import { BoatProvider } from '../../sandbox/boat/boat-provider';
import { SandboxRefused } from '../../sandbox/types';

interface Call { method: string; path: string; body?: any; headers: Record<string, string> }
type Answer = [number, object | string] | Error;

/** Answers Boat gave in the trial, by method and path; a list is worked through, its last entry repeats. */
function boat(answers: Record<string, Answer | Answer[]>, config: { environment: string; size?: string } = { environment: 'marcode' }) {
  const calls: Call[] = [];
  const left = new Map(Object.entries(answers).map(([k, v]) => [k, Array.isArray(v) && !(typeof v[0] === 'number') ? [...v as Answer[]] : [v as Answer]]));
  const api = new BoatApi('k', {
    retryMs: 1, patienceMs: 60,
    fetch: async (url, init) => {
      const path = url.replace('https://boat.dev/api/v1', '');
      calls.push({ method: init.method!, path, headers: init.headers as Record<string, string>, ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) });
      const queue = left.get(`${init.method} ${path.split('?')[0]}`);
      const answer = queue && (queue.length > 1 ? queue.shift()! : queue[0]);
      if (!answer) { throw new Error(`unexpected ${init.method} ${path}`); }
      if (answer instanceof Error) { throw answer; }
      return new Response(typeof answer[1] === 'string' ? answer[1] : JSON.stringify(answer[1]), { status: answer[0] });
    },
  });
  return { provider: new BoatProvider({ type: 'boat', ...config }, api, { pollMs: 1, settleMs: 40 }), calls };
}
const machine = (state: string, more: Partial<BoatMachine> = {}): [number, object] => [200, { sandbox: { id: 'b1', name: 'n', state, stoppedAt: null, dataExpiredAt: null, ...more } }];

suite('BoatProvider', () => {
  test('a machine is made without Boat’s own stop timer, in the one environment', async () => {
    const { provider, calls } = boat({ 'GET /sandboxes': [200, { sandboxes: [{ name: 'add-csv-kkk2', id: 'other' }] }], 'POST /sandboxes': [201, { sandbox: { id: 'b1' } }] }, { environment: 'work', size: 'c-4' });
    assert.deepStrictEqual(await provider.create({ key: 'kkk', name: 'add-csv' }), { id: 'b1' });
    assert.deepStrictEqual([calls[1].body, calls[1].headers['idempotency-key'], calls[1].headers.authorization],
      [{ name: 'add-csv-kkk', environment: 'work', ttlSeconds: null, type: 'c-4' }, 'kkk', 'Bearer k']);
  });

  test('one made before is found by its name, however long ago', async () => {
    const { provider, calls } = boat({ 'GET /sandboxes': [200, { sandboxes: [{ name: 'add-csv-kkk', id: 'b1' }] }] });
    assert.deepStrictEqual([await provider.create({ key: 'kkk', name: 'add-csv' }), calls.length], [{ id: 'b1' }, 1]);
    assert.match(calls[0].path, /name=add-csv-kkk&/);
  });

  test('the key is part of a name of any length', async () => {
    const { provider, calls } = boat({ 'GET /sandboxes': [200, { sandboxes: [] }], 'POST /sandboxes': [201, { sandbox: { id: 'b1' } }] });
    await provider.create({ key: 'k'.repeat(24), name: 'n'.repeat(80) });
    const { name } = calls[1].body as { name: string };
    assert.deepStrictEqual([name.length <= 60, name.endsWith('k'.repeat(24))], [true, true]);
  });

  test('states', async () => {
    const at = '2027-01-01T00:00:00.000Z';
    const { provider } = boat({ 'GET /sandboxes/b1': [
      machine('provisioning'), machine('ready'), machine('idle'), machine('archiving'), machine('archived', { stoppedAt: at }), machine('archived', { dataExpiredAt: at }), [404, { code: 'not_found' }],
    ] });
    const seen = [];
    for (let i = 0; i < 7; i++) { seen.push(await provider.status('b1')); }
    assert.deepStrictEqual(seen.map((s) => s.state), ['starting', 'running', 'running', 'stopped', 'stopped', 'gone', 'gone']);
    assert.strictEqual(seen[4].expiresAt, Date.parse('2027-01-15T00:00:00.000Z'));
  });

  test('a sandbox this key may not see is not taken for gone', async () => {
    const { provider, calls } = boat({ 'GET /sandboxes/b1': [403, { code: 'api_key_sandbox_forbidden', message: 'x' }] });
    await assert.rejects(provider.status('b1'), /no access to that sandbox/);
    await assert.rejects(provider.delete('b1'), /no access to that sandbox/);
    assert.strictEqual(calls.some((c) => c.method === 'DELETE'), false);
  });

  test('delete confirms with the id, and a second one is fine', async () => {
    const { provider, calls } = boat({ 'GET /sandboxes/b1': [machine('ready'), machine('ready'), [404, {}]], 'DELETE /sandboxes/b1': [202, {}] });
    await provider.delete('b1');
    await provider.delete('b1');
    assert.deepStrictEqual(calls.filter((c) => c.method === 'DELETE').map((c) => c.headers['x-ascii-confirm-delete']), ['b1']);
  });

  test('a deletion that does not end, and an answer that breaks off, are not taken for deleted', async () => {
    const slow = boat({ 'GET /sandboxes/b1': machine('ready'), 'DELETE /sandboxes/b1': [202, {}] });
    await assert.rejects(slow.provider.delete('b1'), /has not finished deleting/);
    for (const cut of ['', '{"sandbox": {"id"', '{}']) {
      const { provider, calls } = boat({ 'GET /sandboxes/b1': [200, cut], 'POST /sandboxes/b1/commands': [200, cut], 'GET /sandboxes': [200, cut] });
      await assert.rejects(provider.status('b1'), /Boat/);
      await assert.rejects(provider.delete('b1'), /Boat/);
      await assert.rejects(provider.run('b1', { command: 'true' }), /Boat/);
      await assert.rejects(provider.create({ key: 'k', name: 'n' }), /Boat/);
      assert.strictEqual(calls.some((c) => c.method === 'DELETE' || (c.method === 'POST' && c.path === '/sandboxes')), false);
    }
    const gone = boat({ 'GET /sandboxes/b1': [machine('ready'), [404, {}]], 'DELETE /sandboxes/b1': [404, {}] });
    await gone.provider.delete('b1');
  });

  test('a stop is over when the machine is off, and a refused one is an error', async () => {
    const done = boat({ 'POST /sandboxes/b1/stop': [202, {}], 'GET /sandboxes/b1': [machine('ready'), machine('archiving'), machine('archived')] });
    await done.provider.stop('b1');
    assert.strictEqual(done.calls.length, 4);
    const refused = boat({ 'POST /sandboxes/b1/stop': [202, {}], 'GET /sandboxes/b1': machine('ready', { stop: { status: 'failed', error: 'The disk cannot be saved.' } }) });
    await assert.rejects(refused.provider.stop('b1'), /still running: The disk cannot be saved/);
    const never = boat({ 'POST /sandboxes/b1/stop': [202, {}], 'GET /sandboxes/b1': machine('ready') });
    await assert.rejects(never.provider.stop('b1'), /did not finish stopping/);
  });

  test('a create that is refused says that nothing was made', async () => {
    const made = (answer: Answer) => boat({ 'GET /sandboxes': [200, { sandboxes: [] }], 'POST /sandboxes': answer }).provider.create({ key: 'k', name: 'n' }).then(() => assert.fail(), (e: unknown) => e instanceof SandboxRefused);
    assert.deepStrictEqual([await made([400, { code: 'unknown_environment' }]), await made([402, {}]), await made([409, {}]), await made([500, {}]), await made(new Error('x'))], [true, true, false, false, false]);
  });

  test('looking a machine up by its key makes none', async () => {
    const { provider, calls } = boat({ 'GET /sandboxes': [[200, { sandboxes: [] }], [200, { sandboxes: [{ name: 'n-k', id: 'b1' }] }]] });
    assert.deepStrictEqual([await provider.find({ key: 'k', name: 'n' }), await provider.find({ key: 'k', name: 'n' }), calls.length], [undefined, { id: 'b1' }, 2]);
  });

  test('a question is asked again after a hiccup, a command is not', async () => {
    const { provider, calls } = boat({ 'GET /sandboxes/b1': [[502, 'Bad gateway'], new Error('reset'), machine('ready')], 'POST /sandboxes/b1/commands': new Error('reset') });
    assert.strictEqual((await provider.status('b1')).state, 'running');
    await assert.rejects(provider.run('b1', { command: 'x' }), /cannot be reached/);
    assert.strictEqual(calls.filter((c) => c.method === 'POST').length, 1);
  });

  test('an error never shows the key', async () => {
    const api = new BoatApi('boat_secret', { retryMs: 1, fetch: async () => { throw new Error('bad header "Bearer boat_secret"'); } });
    await assert.rejects(api.call('GET', '/me'), (e: Error) => !e.message.includes('boat_secret'));
  });

  test('a start waits for a stop under way, and does nothing to a running one', async () => {
    const { provider, calls } = boat({ 'GET /sandboxes/b1': [machine('archiving'), machine('archived'), machine('ready')], 'POST /sandboxes/b1/resume': [200, {}] });
    await provider.start('b1');
    await provider.start('b1');
    assert.deepStrictEqual(calls.map((c) => c.method), ['GET', 'GET', 'POST', 'GET']);
  });

  test('a command gets its input, and a busy machine is asked again', async () => {
    const { provider, calls } = boat({ 'POST /sandboxes/b1/commands': [[409, { code: 'sandbox_starting' }], [200, { exitCode: 3, stdout: 'o', stderr: 'e' }], [200, { timedOut: true }]] });
    assert.deepStrictEqual(await provider.run('b1', { command: 'cat', stdin: 'in', timeoutSeconds: 5 }), { exitCode: 3, stdout: 'o', stderr: 'e' });
    assert.deepStrictEqual(calls[1].body, { command: 'cat', stdin: 'in', timeoutSeconds: 5 });
    await assert.rejects(provider.run('b1', { command: 'sleep' }), /longer than 60 seconds/);
  });

  test('failures are said in words', async () => {
    const said = async (answer: Answer) => boat({ 'GET /me': answer }).provider.describe().then(() => '', (e: Error) => e.message);
    assert.match(await said([401, {}]), /does not accept the key.*marcode sandbox add boat/);
    assert.strictEqual(await said([402, { message: 'No credit left.' }]), 'Boat: No credit left.');
    assert.strictEqual(await said([503, { code: 'service_unavailable', message: 'Busy.' }]), 'Boat: Busy.', 'after trying for a while');
    assert.strictEqual(await said(Object.assign(new Error('fetch failed'), { cause: new Error('ENOTFOUND boat.dev') })), 'Boat cannot be reached: ENOTFOUND boat.dev');
  });

  test('the account names the environment too, since a key sees only one', async () => {
    assert.strictEqual((await boat({ 'GET /me': [200, { user: { id: 'u1' } }] }).provider.describe()).account, 'boat:u1/marcode');
  });
});
