import * as assert from 'assert';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ToolCard } from '@/components/tool-card';
import { SAMPLE_TOOL_CALLS } from '../../providers/fake/sample-tools';
import { tool } from '../fixtures/protocol';
import { posted, renderWithStore, sendFromHost } from './harness';

const expand = () => userEvent.click(screen.getByRole('button', { expanded: false }));

suite('ToolCard', () => {
  test('the collapsed row names the tool and its one telling argument', () => {
    renderWithStore(<ToolCard item={tool({
      tool: { kind: 'command', label: 'Bash', command: 'yarn test:unit' },
    })} />);

    screen.getByText('Bash');
    screen.getByText('yarn test:unit');
    // Nothing of the payload leaks before the row is opened.
    assert.strictEqual(document.querySelector('pre') === null, true);
  });

  test('expanding shows the result, and the command only when the row does not already say it', async () => {
    renderWithStore(<ToolCard item={tool({
      tool: { kind: 'command', label: 'Bash', command: 'yarn test:unit' },
      output: { kind: 'text', text: '14 passing' },
    })} />);
    await expand();

    screen.getByText('14 passing');
    assert.strictEqual(screen.queryByText('$') === null, true);
  });

  test('a folded run shows its path once and labels each further call', async () => {
    const edit = (id: string) => tool({
      id,
      tool: { kind: 'file-edit', label: 'Edit', files: [{ path: '/repo/src/a.ts', op: 'modify', edits: [{ before: 'one', after: 'two' }] }] },
    });
    renderWithStore(<ToolCard item={edit('1')} more={[edit('2')]} />);
    await expand();

    // The row header plus one path row in the panel; the second edit adds none.
    assert.strictEqual(screen.getAllByText('/repo/src/a.ts').length, 2);
    screen.getByText(/Edit 2/);
  });

  test('a command with a leading cd keeps its full command in the opened panel', async () => {
    renderWithStore(<ToolCard item={tool({
      tool: { kind: 'command', label: 'Bash', command: 'cd /repo && yarn test:unit' },
      output: { kind: 'text', text: '14 passing' },
    })} />);
    await expand();

    const gutter = screen.getByText('$');
    assert.strictEqual(gutter.getAttribute('aria-hidden'), 'true');
  });

  test('a failed call is named in words, not only in colour', async () => {
    renderWithStore(<ToolCard item={tool({
      tool: { kind: 'command', label: 'Bash', command: 'yarn test:unit' },
      state: 'error',
      output: { kind: 'text', text: 'ENOENT' },
    })} />);

    screen.getByText('failed');
    await expand();
    screen.getByText('Error');
    screen.getByText('ENOENT');
  });

  test('a running call reports itself rather than showing an empty result', async () => {
    renderWithStore(<ToolCard item={tool({
      tool: { kind: 'command', label: 'Bash', command: 'yarn test:unit' },
      state: 'running',
      output: undefined,
    })} />);
    await expand();

    screen.getByText('Running…');
    assert.strictEqual(screen.queryByText('Result') === null, true);
  });

  test('long output is clamped to its opening and its verdict until asked', async () => {
    const output = Array.from({ length: 100 }, (_, i) => `line ${i}`).join('\n');
    renderWithStore(<ToolCard item={tool({
      tool: { kind: 'command', label: 'Bash', command: 'yarn test:unit' },
      output: { kind: 'text', text: output },
    })} />);
    await expand();

    screen.getByText('line 0');
    screen.getByText('line 99');
    assert.strictEqual(screen.queryByText('line 50') === null, true, 'the middle is what buries a transcript');

    await userEvent.click(screen.getByText('80 more lines'));
    screen.getByText('line 50');
  });

  test('an edit renders a diff, and its path opens the file', async () => {
    const item = tool({
      tool: {
        kind: 'file-edit', label: 'Edit',
        files: [{ path: '/repo/src/a.ts', op: 'modify', edits: [{ before: 'one', after: 'two' }] }],
      },
      output: { kind: 'text', text: 'ok' },
    });
    renderWithStore(<ToolCard item={item} />);
    await expand();

    screen.getByText('-one');
    screen.getByText('+two');
    assert.ok(screen.getAllByText('/repo/src/a.ts').length > 0);

    // The full path stays visible while the action still sends that exact path.
    await userEvent.click(screen.getAllByTitle('/repo/src/a.ts').at(-1)!);
    assert.deepStrictEqual(posted().at(-1), { t: 'reveal-file', path: '/repo/src/a.ts' });
  });

  test('an mcp call names its tool and shows its server badge in the collapsed row', () => {
    const item = tool({
      tool: { kind: 'mcp', label: 'create_pr', server: 'github', tool: 'create_pr' },
      output: { kind: 'text', text: 'done' },
    });
    renderWithStore(<ToolCard item={item} />);

    screen.getByText('github');
    assert.strictEqual(screen.getAllByText('create_pr').length, 1);
  });

  // Exercises a genuine `other`-kind call — the fallback a provider's
  // classifier reaches for when nothing more specific fits — rather than the
  // shim that used to stand in for a missing `tool` field.
  test('an unserializable argument renders instead of throwing during a turn', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    renderWithStore(<ToolCard item={tool({
      tool: { kind: 'other', label: 'create_pr', raw: circular },
    })} />);

    screen.getByText('create_pr');
  });

  // One case per canonical `ToolCall` kind, driven off the same
  // `SAMPLE_TOOL_CALLS` fixture the fake-provider exhaustiveness test checks,
  // so the renderer's coverage and the fixture's coverage never drift apart.
  test('a command card shows its command', () => {
    renderWithStore(<ToolCard item={tool({ tool: SAMPLE_TOOL_CALLS['command'] })} />);
    screen.getByText('yarn test:unit');
  });

  test('a file-edit card shows the whole path, leaving the trimming to the layout', () => {
    renderWithStore(<ToolCard item={tool({ tool: SAMPLE_TOOL_CALLS['file-edit'] })} />);
    assert.strictEqual(screen.getByText(/webview\/components\/tool-render\.ts$/).textContent?.startsWith('…') === false, true);
  });

  test('a file-read card shows its path', () => {
    renderWithStore(<ToolCard item={tool({ tool: SAMPLE_TOOL_CALLS['file-read'] })} />);
    screen.getByText('src/protocol/messages.ts');
  });

  test('a search card shows its pattern', () => {
    renderWithStore(<ToolCard item={tool({ tool: SAMPLE_TOOL_CALLS['search'] })} />);
    screen.getByText('describeTool');
  });

  test('a web card shows the URL host', () => {
    renderWithStore(<ToolCard item={tool({ tool: SAMPLE_TOOL_CALLS['web'] })} />);
    screen.getByText('example.dev');
  });

  test('a todos card shows the in-progress item', () => {
    renderWithStore(<ToolCard item={tool({ tool: SAMPLE_TOOL_CALLS['todos'] })} />);
    screen.getByText('Rewrite the renderer');
  });

  test('a plan card shows its text', () => {
    renderWithStore(<ToolCard item={tool({ tool: SAMPLE_TOOL_CALLS['plan'] })} />);
    screen.getByText('Map, render, then contract.');
  });

  test('a completed plan opens the SDK-reported Markdown file', async () => {
    renderWithStore(<ToolCard item={tool({
      tool: SAMPLE_TOOL_CALLS['plan'],
      output: { kind: 'plan', plan: '# Feed', filePath: '/repo/.claude/plans/feed.md' },
    })} />);

    await waitFor(() => assert.deepStrictEqual(
      posted().filter((message) => message.t === 'reveal-file'),
      [{ t: 'reveal-file', path: '/repo/.claude/plans/feed.md' }],
    ));
  });

  test('a failed plan does not open its Markdown file', () => {
    renderWithStore(<ToolCard item={tool({
      tool: SAMPLE_TOOL_CALLS['plan'],
      state: 'error',
      output: { kind: 'plan', plan: '# Feed', filePath: '/repo/.claude/plans/feed.md' },
    })} />);

    assert.deepStrictEqual(posted().filter((message) => message.t === 'reveal-file'), []);
  });

  test('a subagent card shows the agent name', () => {
    renderWithStore(<ToolCard item={tool({ tool: SAMPLE_TOOL_CALLS['subagent'] })} />);
    screen.getByText('Explore');
  });

  test('an image card shows its revised prompt', () => {
    renderWithStore(<ToolCard item={tool({ tool: SAMPLE_TOOL_CALLS['image'] })} />);
    screen.getByText('a red bicycle');
  });

  test('an image card renders its data URI as an img once expanded', async () => {
    renderWithStore(<ToolCard item={tool({
      tool: SAMPLE_TOOL_CALLS['image'],
      output: { kind: 'image', dataUri: 'data:image/png;base64,AAAA' },
    })} />);
    await expand();
    const img = screen.getByAltText('Generated image');
    assert.strictEqual(img.getAttribute('src'), 'data:image/png;base64,AAAA');
  });

  test('an image card\'s download button saves the data URI through the host', async () => {
    renderWithStore(<ToolCard item={tool({
      tool: SAMPLE_TOOL_CALLS['image'],
      output: { kind: 'image', dataUri: 'data:image/png;base64,AAAA' },
    })} />);
    await expand();
    await userEvent.click(screen.getByRole('button', { name: 'Download image' }));
    assert.deepStrictEqual(
      posted().filter((m) => m.t === 'export-image'),
      [{ t: 'export-image', dataUri: 'data:image/png;base64,AAAA' }],
    );
  });

  suite('images inside a json result', () => {
    const ref = { type: 'image-ref' as const, sessionId: 's1', itemId: 'i1', index: 0, mediaType: 'image/png', bytes: 2048 };
    const card = () => <ToolCard item={tool({
      tool: { kind: 'file-read', label: 'Read', path: '/tmp/shot.png' }, output: { kind: 'json', value: [ref] },
    })} />;
    const requests = () => posted().flatMap((m) => (m.t === 'request-tool-image' ? [m] : []));

    test('the bytes are asked for only when the card opens, then shown', async () => {
      renderWithStore(card());
      assert.strictEqual(requests().length, 0);
      await expand();
      assert.deepStrictEqual(requests().map((m) => m.ref), [ref]);
      screen.getByText('Loading image…');
      sendFromHost({ t: 'tool-image', reqId: requests()[0].reqId, dataUri: 'data:image/png;base64,AAAA' });
      assert.strictEqual(screen.getByAltText('Tool result image').getAttribute('src'), 'data:image/png;base64,AAAA');
      screen.getByRole('button', { name: 'Copy image' });
    });

    test('an image the host cannot produce says so and can be retried', async () => {
      renderWithStore(card());
      await expand();
      sendFromHost({ t: 'tool-image', reqId: requests()[0].reqId, dataUri: null });
      screen.getByText('Could not load this image.');
      await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
      assert.strictEqual(requests().length, 2);
      assert.strictEqual(document.activeElement === document.body, false, 'focus stays in the card');
      sendFromHost({ t: 'tool-image', reqId: requests()[1].reqId, dataUri: 'data:image/png;base64,BBBB' });
      screen.getByAltText('Tool result image');
      assert.strictEqual(document.activeElement === document.body, false, 'and after the image arrives');
    });

    test('an inline block from an older daemon is shown without asking', async () => {
      renderWithStore(<ToolCard item={tool({
        tool: { kind: 'file-read', label: 'Read', path: '/tmp/shot.png' },
        output: { kind: 'json', value: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] },
      })} />);
      await expand();
      assert.strictEqual(document.querySelector('img')?.getAttribute('src'), 'data:image/png;base64,AAAA');
      assert.strictEqual(requests().length, 0);
    });
  });

  test('an mcp card shows the server chip and the tool alone as the primary', () => {
    renderWithStore(<ToolCard item={tool({ tool: SAMPLE_TOOL_CALLS['mcp'] })} />);
    screen.getByText('github');
    // The server must not also appear glued onto the primary — that was the
    // duplication this header was fixed to drop.
    assert.strictEqual(screen.queryByText('github · create_issue') === null, true);
    assert.strictEqual(screen.queryByText(/create_issue.*·/) === null, true);
  });

  test('an other card shows its label and scalar arguments', async () => {
    renderWithStore(<ToolCard item={tool({ tool: SAMPLE_TOOL_CALLS['other'] })} />);
    screen.getByText('Bananas');

    await expand();
    screen.getByText('peeled');
    screen.getByText('true');
  });
});
