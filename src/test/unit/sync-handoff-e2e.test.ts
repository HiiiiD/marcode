import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { suite, teardown, test } from 'mocha';
import { gitIn, originAndClones } from '../fixtures/git-repos';
import { cleanUpHosts, type Machine, twoHosts, until } from '../fixtures/two-hosts';

teardown(cleanUpHosts);

/** Everything a person would notice changing in a checkout. */
async function checkoutOf(root: string) {
  const git = gitIn(root);
  const names = git('ls-files', '-z', '--cached', '--others', '--exclude-standard').split('\0').filter(Boolean).sort();
  const files = await Promise.all(names.map(async (f) => [f, await fs.readFile(path.join(root, f), 'utf8').catch(() => 'gone')]));
  return { head: git('rev-parse', 'HEAD').trim(), branch: git('branch', '--show-current').trim(), index: git('ls-files', '-s'), files };
}
const said = async (at: Machine, id: string) => (await (await at.host.manager.open(id)).snapshot()).items.flatMap((i) => (i.role === 'user' ? [i.text] : []));

suite('handing a session to another machine (end to end)', function () {
  this.timeout(60_000);

  test('the unfinished code, the conversation and the message arrive; the source keeps its files and hears it finished', async () => {
    const { origin, dirs } = await originAndClones(['desk', 'laptop']);
    // From the laptop to the desk, which accepts work.
    const { desk, laptop } = await twoHosts({ repos: [dirs[0], dirs[1]] });
    const git = gitIn(laptop.repo);
    git('checkout', '-q', '-b', 'feat/x');
    await fs.writeFile(path.join(laptop.repo, 'committed.txt'), 'only here\n');
    git('add', '-A');
    git('commit', '-qm', 'not pushed');
    await fs.writeFile(path.join(laptop.repo, 'README.md'), 'one\nchanged\n');
    await fs.writeFile(path.join(laptop.repo, 'staged.txt'), 'staged\n');
    git('add', 'staged.txt');
    await fs.writeFile(path.join(laptop.repo, 'new.txt'), 'new\n');
    const before = await checkoutOf(laptop.repo);
    const originRefs = gitIn(origin)('for-each-ref');

    const session = await laptop.host.manager.create('fake', laptop.repo);
    const id = session.state.id;
    await laptop.host.manager.setLayout({ root: { kind: 'split', orientation: 'vertical', size: 100, children: [{ kind: 'leaf', sessionId: id, size: 100 }] }, presets: [] });
    session.send('started on the laptop');
    await until('the first turn', () => session.state.status === 'idle');

    const panel = async () => {
      laptop.answers.length = 0;
      await laptop.router.handle({ t: 'request-handoff-panel', id });
      const m = laptop.answers.find((a) => a.t === 'handoff-panel');
      return m?.t === 'handoff-panel' ? m.panel : undefined;
    };
    await until('the desk can take it', async () => { const p = await panel(); return p?.machines.some((m) => m.name === 'desk' && !m.refusal) === true; });
    const shown = (await panel())!;
    assert.deepStrictEqual([shown.branch, shown.unpushed, shown.files, shown.blocked], ['feat/x', 1, 3, undefined]);

    await laptop.router.handle({ t: 'hand-off', id, deviceId: shown.machines[0].id, prompt: 'finish it on the desk', cancelTurn: false });
    await until('handed over', () => laptop.row(id)?.remote?.handedOff === true, 40_000);
    await until('the desk ran it', () => desk.row(id)?.remote === undefined && desk.row(id)?.status === 'idle' && desk.row(id)?.turnEndedAt !== undefined);

    assert.deepStrictEqual(await said(desk, id), ['started on the laptop', 'finish it on the desk']);
    const landed = desk.row(id)!.cwd;
    assert.strictEqual(landed !== desk.repo, true);
    const there = await checkoutOf(landed);
    assert.strictEqual(there.head, before.head);
    assert.deepStrictEqual(there.files, before.files);
    assert.strictEqual(gitIn(landed)('diff', '--cached', '--name-only'), '');

    assert.deepStrictEqual(await checkoutOf(laptop.repo), before);
    assert.strictEqual(gitIn(origin)('for-each-ref'), originRefs);
    await until('finished, on the laptop', () => laptop.row(id)?.finishedAt !== undefined);
    assert.deepStrictEqual(await said(laptop, id), ['started on the laptop', 'finish it on the desk']);
    await laptop.router.handle({ t: 'mark-seen', id });
    assert.strictEqual(laptop.row(id)?.finishedAt, undefined);
  });
});
