import * as assert from 'node:assert';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import { type AddressInfo, connect } from 'node:net';
import { suite, test } from 'mocha';
import { LiveHub } from '../../sync-server/live-hub';

suite('passing live text on', () => {
  test('a removed device that reads nothing is written to no more', async () => {
    const hub = new LiveHub();
    let res!: ServerResponse;
    const server = createServer((_req, r) => { res = r; hub.open('c', 'lost', r); });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const socket = connect((server.address() as AddressInfo).port, '127.0.0.1');
    socket.write('GET / HTTP/1.1\r\nhost: x\r\n\r\n');
    await once(socket, 'data');
    socket.pause();
    const failed: Error[] = [];
    try {
      for (let i = 0; i < 9; i++) { hub.send('c', { deviceId: 'd', epoch: 1, body: 'x'.repeat(100_000) }); }
      res.prependListener('error', (err) => { failed.push(err); });
      hub.closeDevice('lost');
      assert.strictEqual(hub.send('c', { deviceId: 'd', epoch: 1, body: 'more' }).watchers, 0);
      await new Promise((r) => setTimeout(r, 30));
      assert.deepStrictEqual(failed, []);
    } finally { hub.close(); socket.destroy(); server.closeAllConnections(); server.close(); }
  });
});
