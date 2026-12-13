import * as assert from 'assert';
import * as frames from '../fixtures/opencode-acp-frames.json';
import { createOpenCodeTools, openCodeTools, toToolCall, toToolOutput } from '../../providers/opencode2/map-tools';
import type { AcpToolCall } from '../../providers/acp/map-updates';

suite('opencode toToolCall', () => {
  test('server discovery stays local to each run', async () => {
    const tools = createOpenCodeTools(async () => ['OpenPencil']);
    const other = createOpenCodeTools(async () => ['github']);
    await tools.ready?.();
    await other.ready?.();
    const call = { toolCallId: 't', title: 'OpenPencil_query_nodes' };
    assert.strictEqual(tools.call(call).kind, 'mcp');
    assert.strictEqual(other.call(call).kind, 'other');
  });

  test('classifies a configured MCP server without losing underscores in its tool name', () => {
    assert.deepStrictEqual(toToolCall({
      toolCallId: 't', kind: 'other', title: 'OpenPencil_query_nodes', rawInput: { query: 'frame' },
    }, ['OpenPencil']), {
      kind: 'mcp', label: 'query_nodes', server: 'OpenPencil', tool: 'query_nodes', input: { query: 'frame' },
    });
  });

  test('uses the longest known server prefix and classifies MCP before input heuristics', () => {
    assert.deepStrictEqual(toToolCall({
      toolCallId: 't', kind: 'search', title: 'design_tools_query_nodes', rawInput: { todos: [] },
    }, ['design', 'design_tools']), {
      kind: 'mcp', label: 'query_nodes', server: 'design_tools', tool: 'query_nodes', input: { todos: [] },
    });
  });

  test('an execute call carries the command and cwd', () => {
    assert.deepStrictEqual(
      toToolCall(frames.updates.bashToolCallInProgress as unknown as AcpToolCall), {
        kind: 'command', label: 'Shell', command: 'echo hi',
        cwd: 'C:/Users/dev/AppData/Local/Temp/opencode-acp-spike/sandbox',
      });
  });

  test('an execute call with no command yet falls back to the title', () => {
    assert.deepStrictEqual(
      toToolCall(frames.updates.bashToolCall as unknown as AcpToolCall), {
        kind: 'command', label: 'Shell', command: 'bash',
        cwd: 'C:/Users/dev/AppData/Local/Temp/opencode-acp-spike/sandbox',
      });
  });

  test('an edit call becomes a file-edit with before/after and POSIX separators', () => {
    assert.deepStrictEqual(
      toToolCall(frames.updates.editToolCallCompleted as unknown as AcpToolCall), {
        kind: 'file-edit', label: 'Edit',
        files: [{
          path: 'C:/Users/dev/AppData/Local/Temp/opencode-acp-spike/sandbox/notes.txt',
          op: 'create',
          edits: [{ after: 'hi' }],
        }],
      });
  });

  test('a write with no diff block still becomes a file-edit, from locations/rawInput', () => {
    assert.deepStrictEqual(
      toToolCall(frames.updates.writeToolCallCreate as unknown as AcpToolCall), {
        kind: 'file-edit', label: 'Edit',
        files: [{
          path: 'E:/Efebia/hiiiid-code/scratch/spike-note.txt',
          op: 'create',
          edits: [{ after: 'hello\n' }],
        }],
      });
  });

  test('a write with no diff block over an existing file is a modify, with no fabricated diff', () => {
    assert.deepStrictEqual(
      toToolCall(frames.updates.writeToolCallModify as unknown as AcpToolCall), {
        kind: 'file-edit', label: 'Edit',
        files: [{ path: 'E:/Efebia/hiiiid-code/scratch/spike-note.txt', op: 'modify' }],
      });
  });

  test('an edit names the file from its output metadata when input and locations are absent', () => {
    const call = {
      toolCallId: 't', kind: 'edit', title: 'Edit',
      rawOutput: { metadata: { filepath: 'E:\\Efebia\\hiiiid-code\\src\\extension.ts', exists: true } },
    } as unknown as AcpToolCall;
    assert.deepStrictEqual(toToolCall(call), {
      kind: 'file-edit', label: 'Edit',
      files: [{ path: 'E:/Efebia/hiiiid-code/src/extension.ts', op: 'modify' }],
    });
  });

  test('an apply_patch edit derives its files from the patch headers', () => {
    const call = {
      toolCallId: 't', kind: 'edit', title: 'Edit',
      rawInput: { patchText: '*** Begin Patch\n*** Update File: src/a.ts\n*** Add File: src/b.ts\n*** Delete File: src/c.ts\n*** End Patch' },
    } as unknown as AcpToolCall;
    assert.deepStrictEqual(toToolCall(call), {
      kind: 'file-edit', label: 'Edit', files: [
        { path: 'src/a.ts', op: 'modify' },
        { path: 'src/b.ts', op: 'create' },
        { path: 'src/c.ts', op: 'delete' },
      ],
    });
  });

  test('an edit over existing text is a modify, not a create', () => {
    const call = {
      toolCallId: 't', kind: 'edit', title: 'a.ts',
      content: [{ type: 'diff', path: '/w/a.ts', oldText: 'before', newText: 'after' }],
    } as unknown as AcpToolCall;
    assert.deepStrictEqual(toToolCall(call), {
      kind: 'file-edit', label: 'Edit',
      files: [{ path: '/w/a.ts', op: 'modify', edits: [{ before: 'before', after: 'after' }] }],
    });
  });

  test('a read call becomes file-read from its location', () => {
    const call = {
      toolCallId: 't', kind: 'read', title: 'read', locations: [{ path: '/w/a.ts' }],
    } as unknown as AcpToolCall;
    assert.deepStrictEqual(toToolCall(call),
      { kind: 'file-read', label: 'Read', path: '/w/a.ts' });
  });

  test('a read call falls back to rawInput.filePath before its location arrives', () => {
    assert.deepStrictEqual(
      toToolCall(frames.updates.readToolCallInProgress as unknown as AcpToolCall), {
        kind: 'file-read', label: 'Read',
        path: 'C:/Users/dev/AppData/Local/Temp/oc-read-spike/notes.txt',
      });
  });

  test('a read call with no path yet is still labelled Read, not the vendor title', () => {
    assert.deepStrictEqual(
      toToolCall(frames.updates.readToolCall as unknown as AcpToolCall),
      { kind: 'other', label: 'Read', raw: {} });
  });

  test('a glob call becomes a files search from its pattern and path', () => {
    assert.deepStrictEqual(
      toToolCall(frames.updates.globToolCallInProgress as unknown as AcpToolCall), {
        kind: 'search', label: 'Search', pattern: '*.md', mode: 'files',
        scope: 'E:/Efebia/hiiiid-code/.claude/commands',
      });
  });

  test('a grep-titled search call is a content search, not a files search', () => {
    const call = {
      toolCallId: 't', kind: 'search', title: 'grep', rawInput: { pattern: 'TODO' },
    } as unknown as AcpToolCall;
    assert.deepStrictEqual(toToolCall(call),
      { kind: 'search', label: 'Search', pattern: 'TODO', mode: 'content' });
  });

  test('a search call with no pattern yet falls through to other, not a hidden empty pattern', () => {
    const call = { toolCallId: 't', kind: 'search', title: 'glob', rawInput: {} } as unknown as AcpToolCall;
    assert.deepStrictEqual(toToolCall(call), { kind: 'other', label: 'Search', raw: {} });
  });

  test('an unknown kind falls through to other, carrying its raw input', () => {
    const call = {
      toolCallId: 't', kind: 'teleport', title: 'grab it', rawInput: { url: 'https://x' },
    } as unknown as AcpToolCall;
    assert.deepStrictEqual(toToolCall(call),
      { kind: 'other', label: 'grab it', raw: { url: 'https://x' } });
  });

  test('a fetch call becomes a web card from its url', () => {
    const call = {
      toolCallId: 't', kind: 'fetch', title: 'webfetch', rawInput: { url: 'https://x.dev/docs', format: 'markdown' },
    } as unknown as AcpToolCall;
    assert.deepStrictEqual(toToolCall(call),
      { kind: 'web', label: 'WebFetch', url: 'https://x.dev/docs' });
  });

  test('a fetch call with no url yet falls through to other', () => {
    const call = { toolCallId: 't', kind: 'fetch', title: 'webfetch', rawInput: {} } as unknown as AcpToolCall;
    assert.deepStrictEqual(toToolCall(call), { kind: 'other', label: 'WebFetch', raw: {} });
  });

  // Observed live: opencode sends the self-control call as kind 'other'
  // with title `${mcpServerName}_${toolId}` and no separate marker for the
  // join, unlike Claude's self-delimiting `mcp__server__tool`.
  test('a self-control call is recognised from its title, not its kind', () => {
    const call = {
      toolCallId: 't', kind: 'other', title: 'marcode_self_control_marcode__list_sessions',
      rawInput: {},
    } as unknown as AcpToolCall;
    assert.deepStrictEqual(toToolCall(call), {
      kind: 'mcp', label: 'marcode__list_sessions',
      server: 'marcode_self_control', tool: 'marcode__list_sessions',
    });
  });

  test('a self-control call carries its input when non-empty', () => {
    const call = {
      toolCallId: 't', kind: 'other', title: 'marcode_self_control_marcode__send_message',
      rawInput: { to: 'claude-n', text: 'hi' },
    } as unknown as AcpToolCall;
    assert.deepStrictEqual(toToolCall(call), {
      kind: 'mcp', label: 'marcode__send_message',
      server: 'marcode_self_control', tool: 'marcode__send_message',
      input: { to: 'claude-n', text: 'hi' },
    });
  });

  test('new self-control tools are recognized as MCP calls', () => {
    for (const tool of ['marcode__list_models', 'marcode__spawn_collaborators']) {
      const call = {
        toolCallId: 't', kind: 'other', title: `marcode_self_control_${tool}`,
        rawInput: { query: 'test' },
      } as unknown as AcpToolCall;
      assert.deepStrictEqual(toToolCall(call), {
        kind: 'mcp', label: tool, server: 'marcode_self_control', tool,
        input: { query: 'test' },
      });
    }
  });

  // Observed live (opencode 1.18.30): the native `skill` tool always titles
  // itself `Loaded skill: <name>`, kind 'other', rawInput `{ name }`.
  test('a skill invocation is recognised from its title, not its kind', () => {
    const call = {
      toolCallId: 't', kind: 'other', title: 'Loaded skill: pr-summary',
      rawInput: { name: 'pr-summary' },
    } as unknown as AcpToolCall;
    assert.deepStrictEqual(toToolCall(call),
      { kind: 'command', label: 'Skill', command: '', skill: 'pr-summary' });
  });

  test('a skill invocation falls back to the title suffix when rawInput lacks name', () => {
    const call = {
      toolCallId: 't', kind: 'other', title: 'Loaded skill: pr-summary', rawInput: {},
    } as unknown as AcpToolCall;
    assert.deepStrictEqual(toToolCall(call),
      { kind: 'command', label: 'Skill', command: '', skill: 'pr-summary' });
  });

  // Observed live (opencode 1.18.30): the native `todowrite` tool titles
  // itself `${n} todos` (n = non-completed count) and kind 'other', but the
  // signal used here is the param shape (`rawInput.todos`), not that title —
  // a fully-completed list still reads "0 todos" and would misclassify.
  test('a todowrite call is recognised from its param shape, not its kind or title', () => {
    const call = {
      toolCallId: 't', kind: 'other', title: '2 todos',
      rawInput: {
        todos: [
          { content: 'Inspect commits and diff against origin/master', status: 'in_progress', priority: 'high' },
          { content: 'Compose raw markdown PR summary', status: 'pending', priority: 'high' },
        ],
      },
    } as unknown as AcpToolCall;
    assert.deepStrictEqual(toToolCall(call), {
      kind: 'todos', label: 'Todos',
      items: [
        { status: 'in_progress', text: 'Inspect commits and diff against origin/master' },
        { status: 'pending', text: 'Compose raw markdown PR summary' },
      ],
    });
  });

  test('a fully-completed todowrite call is still todos, not misread from its "0 todos" title', () => {
    const call = {
      toolCallId: 't', kind: 'other', title: '0 todos',
      rawInput: { todos: [{ content: 'Ship it', status: 'completed', priority: 'high' }] },
    } as unknown as AcpToolCall;
    assert.deepStrictEqual(toToolCall(call),
      { kind: 'todos', label: 'Todos', items: [{ status: 'completed', text: 'Ship it' }] });
  });

  test('a third-party MCP call with an unrecognised tool id is not misclassified', () => {
    const call = {
      toolCallId: 't', kind: 'other', title: 'github_list_repos', rawInput: {},
    } as unknown as AcpToolCall;
    assert.deepStrictEqual(toToolCall(call), { kind: 'other', label: 'github_list_repos', raw: {} });
  });
});

suite('opencode toToolOutput', () => {
  test('an MCP call with todos input retains its server output', async () => {
    const tools = createOpenCodeTools(async () => ['OpenPencil']);
    await tools.ready?.();
    assert.deepStrictEqual(tools.output({
      toolCallId: 't', title: 'OpenPencil_update', rawInput: { todos: [] },
      content: [{ type: 'content', content: { type: 'text', text: 'Updated' } }],
    }), { kind: 'text', text: 'Updated' });
  });

  test('text content becomes text output', () => {
    assert.deepStrictEqual(
      toToolOutput(frames.updates.bashToolCallCompleted as unknown as AcpToolCall),
      { kind: 'text', text: 'hi\r\n' });
  });

  test('an edit reports none — its diff belongs to the call', () => {
    assert.deepStrictEqual(
      toToolOutput(frames.updates.editToolCallCompleted as unknown as AcpToolCall),
      { kind: 'none' });
  });

  test('a call with no content at all reports none', () => {
    assert.deepStrictEqual(toToolOutput({ toolCallId: 't' }), { kind: 'none' });
  });

  test('a todowrite call reports none — its list belongs to the call, not the output', () => {
    const call = {
      toolCallId: 't', rawInput: { todos: [{ content: 'Ship it', status: 'completed' }] },
      content: [{ type: 'content', content: { type: 'text', text: '[{"content":"Ship it"}]' } }],
    } as unknown as AcpToolCall;
    assert.deepStrictEqual(toToolOutput(call), { kind: 'none' });
  });
});

suite('opencode2 subagent tool', () => {
  const id = 'call_10137e52b1dc48eb8893e3fcbb2a7ba7';
  const v2InProgress = {"toolCallId":id,"kind":"think","status":"in_progress","title":"subagent","locations":[],"rawInput":{"agent":"general","description":"Read a.txt","prompt":"Read the file a.txt in the current working directory and report its complete contents back to me. Do not modify any files."},"sessionUpdate":"tool_call_update"};
  const v2Completed = {"toolCallId":id,"status":"completed","content":[{"content":{"text":"The subagent is working in the background (sessionID: ses_d8f781692ffeUeVP7VCLzGchhS). You will receive a <background-result kind=\"subagent\"> message when it goes idle, and again after each later round of work.","type":"text"},"type":"content"}],"locations":[],"rawOutput":{"metadata":{"sessionID":"ses_d8f781692ffeUeVP7VCLzGchhS"}},"sessionUpdate":"tool_call_update"};
  const v1Completed = {"toolCallId":"call_v1","status":"completed","content":[{"content":{"text":"done","type":"text"},"type":"content"}],"locations":[],"rawOutput":{"metadata":{"sessionId":"ses_v1child"}},"sessionUpdate":"tool_call_update"};

  test('v2 completed subagent frame names the child and is background', () => {
    assert.deepStrictEqual(openCodeTools.subagentSpawn?.(v2Completed), {
      taskToolCallId: id, childSessionId: 'ses_d8f781692ffeUeVP7VCLzGchhS', background: true,
    });
  });

  test('a v2 subagent spawn is background whatever its completed text says', () => {
    const reworded = { ...v2Completed, content: [{ content: { text: 'Subagent started (sessionID: ses_x).', type: 'text' }, type: 'content' }] };
    assert.strictEqual(openCodeTools.subagentSpawn?.(reworded)?.background, true);
    assert.strictEqual(openCodeTools.subagentSpawn?.({ ...v2Completed, content: [] })?.background, true);
  });

  test('v1 completed task frame is not background', () => {
    assert.deepStrictEqual(openCodeTools.subagentSpawn?.(v1Completed), {
      taskToolCallId: 'call_v1', childSessionId: 'ses_v1child', background: false,
    });
  });

  test('a completed frame with no metadata is no spawn', () => {
    assert.strictEqual(openCodeTools.subagentSpawn?.({ ...v2Completed, rawOutput: {} }), undefined);
  });

  test('v2 subagent in_progress classifies like v1 task', () => {
    const v1 = toToolCall({ ...v2InProgress, title: 'task' } as AcpToolCall);
    const v2 = toToolCall(v2InProgress as AcpToolCall);
    assert.strictEqual(v2.kind, v1.kind);
    assert.strictEqual(v2.label, 'subagent');
  });
});
