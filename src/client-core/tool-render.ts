// Pure description layer for tool calls: turns a canonical `ToolCall` (plus
// its `ToolOutput`) into a one-line header and a list of typed blocks. Kept
// React-free — same reason as tool-card-format.ts — so the whole mapping is
// unit-testable in the Node/mocha harness without a DOM.
//
// Classification itself happens upstream, in each provider's adapter — this
// module only renders the canonical shape it produces. Nothing here branches
// on a tool's name.

import type { FileEdit, TodoStatus, ToolCall, ToolImageRef, ToolOutput } from '../protocol/messages';
import { inlineImage, isToolImageRef } from '../shared/tool-image';
import { safeStringify } from './tool-card-format';

/** Which lucide glyph the card draws. Resolved to a component in tool-body.tsx. */
export type ToolGlyph =
  | 'terminal' | 'file-pen' | 'file-plus' | 'file-text' | 'search'
  | 'folder-search' | 'globe' | 'list-todo' | 'bot' | 'send' | 'wrench' | 'image';

export interface ToolHeader {
  glyph: ToolGlyph;
  /**
   * The tool's own name — familiarity beats a translated verb here — except
   * for a skill invocation (Claude's native `Skill` tool, or a Codex
   * plugin-resolved shell command), where the skill's own name leads instead
   * (see `describeTool`'s `command` arm). Every other kind's `verb` is
   * exactly the `label` its provider's `map-tools.ts` classified it with.
   */
  verb: string;
  /** The one argument worth a sidebar's width. Empty when there isn't one. */
  primary: string;
  /** `primary` is a file path: shown whole, and when the row is too narrow the start gives way, not the file name. */
  path?: boolean;
  /** Render `primary` in the editor font (a command, a path, a pattern). */
  mono: boolean;
  /** Full value for the `title` attribute when `primary` is truncated. */
  full?: string;
}

export type ToolBlock =
  /** Muted prose: a tool's own `description`, or a "not run yet" note. */
  | { kind: 'note'; text: string }
  /** A labelled scalar argument — `glob`, `limit`, `timeout`. */
  | { kind: 'field'; label: string; value: string }
  /** A shell command, drawn behind a `$` gutter. */
  | { kind: 'command'; text: string }
  /** A file path, drawn as a reveal-in-editor control. */
  | { kind: 'path'; path: string; hint?: string }
  /** Unified-ish diff lines, each already prefixed with ` `, `+` or `-`. */
  | { kind: 'diff'; lines: string[]; unified?: string }
  | { kind: 'todos'; items: { status: TodoStatus; text: string }[] }
  /** Free text shown in the editor font, clamped by the card. */
  | { kind: 'lines'; text: string; tone: 'output' | 'error' | 'code' }
  | { kind: 'json'; text: string }
  /** A `data:` URI, already self-contained — no webview resource root needed. */
  | { kind: 'image'; dataUri: string }
  | { kind: 'image-ref'; ref: ToolImageRef };

/** The last three segments, which is what tells two files apart; a drive or root prefix says nothing at this width. */
export function shortPath(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  if (parts.length <= 3) { return path; }
  return `…/${parts.slice(-3).join('/')}`;
}

export interface Clamped {
  head: string[];
  tail: string[];
  /** Lines omitted between head and tail. Zero means nothing was dropped. */
  hidden: number;
}

/**
 * Head-and-tail clamp. A 500-line test run has its verdict in the last few
 * lines and its command echo in the first few; the middle is what buries the
 * rest of the transcript. Clamping only kicks in when it actually saves more
 * lines than the divider costs.
 */
export function clampLines(text: string, head = 12, tail = 8): Clamped {
  const lines = text.replace(/\n+$/, '').split('\n');
  if (lines.length <= head + tail + 1) {
    return { head: lines, tail: [], hidden: 0 };
  }
  return {
    head: lines.slice(0, head),
    tail: lines.slice(lines.length - tail),
    hidden: lines.length - head - tail,
  };
}

/** The header line is for telling commands apart, and a leading `cd <workspace> &&` is the same on every one of them. */
function withoutLeadingCd(command: string): string {
  const stripped = command.replace(/^\s*cd\s+(?:"[^"]*"|'[^']*'|[^\s&;]+)\s*&&\s*/, '');
  return stripped.length > 0 ? stripped : command;
}

const OTHER_TARGET_KEYS = ['skill', 'query', 'name', 'description', 'task_id', 'taskId', 'id', 'command', 'path', 'url', 'prompt'];

/** For a tool we do not classify, the one argument that says what the call is about, so the row is never a bare name. */
function otherTarget(raw: unknown): string {
  if (typeof raw !== 'object' || raw === null) { return ''; }
  const record = raw as Record<string, unknown>;
  for (const key of OTHER_TARGET_KEYS) {
    const value = record[key];
    if (typeof value === 'string' && value.trim() !== '') { return value.trim().replace(/\s+/g, ' '); }
  }
  return '';
}

const MAX_MCP_ARGS = 8;
const MAX_MCP_VALUE = 240;

/** What an MCP call is being asked to do: the arguments themselves, so an approval is made on the real values. */
function mcpArguments(input: Record<string, unknown> | undefined): ToolBlock[] {
  if (!input) { return []; }
  const entries = Object.entries(input);
  const shown = entries.slice(0, MAX_MCP_ARGS).map(([label, value]): ToolBlock => {
    const text = typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value));
    return { kind: 'field', label, value: text.length > MAX_MCP_VALUE ? `${text.slice(0, MAX_MCP_VALUE)}…` : text };
  });
  if (entries.length > MAX_MCP_ARGS) { shown.push({ kind: 'note', text: `${entries.length - MAX_MCP_ARGS} more arguments` }); }
  return shown;
}

/** `full` is only worth carrying when the header will actually truncate. */
function header(glyph: ToolGlyph, verb: string, primary: string, mono: boolean, path = false): ToolHeader {
  return { glyph, verb, mono, primary, ...(path ? { path: true } : {}), ...(primary.length > 40 ? { full: primary } : {}) };
}

export function describeTool(tool: ToolCall): ToolHeader {
  switch (tool.kind) {
    case 'command':
      // A Codex command resolved to a trusted plugin script leads with the
      // skill's own identity, not the pwsh wrapper that actually ran — same
      // reasoning as `subagent_type` for the Agent tool, below. The raw
      // command is still one click away in `describeInput`.
      return tool.skill
        ? header('bot', tool.label, tool.skill, false)
        : header('terminal', tool.label, withoutLeadingCd(tool.command), true);

    case 'file-edit': {
      const glyph = tool.files.length > 0 && tool.files.every((f) => f.op === 'create')
        ? 'file-plus'
        : 'file-pen';
      let primary = tool.files.length === 1 ? tool.files[0].path : '';
      if (tool.files.length > 1) {
        primary = `${tool.files.length} files`;
      }
      return header(glyph, tool.label, primary, true, tool.files.length === 1);
    }

    case 'file-read':
      return header('file-text', tool.label, tool.path, true, true);

    case 'search':
      return header(
        tool.mode === 'content' ? 'search' : 'folder-search',
        tool.label, tool.pattern, true,
      );

    case 'web':
      return header('globe', tool.label, tool.query ?? hostOf(tool.url) ?? '', false);

    case 'todos': {
      const active = tool.items.find((item) => item.status === 'in_progress');
      const primary = active?.text
        ?? `${tool.items.length} ${tool.items.length === 1 ? 'item' : 'items'}`;
      return header('list-todo', tool.label, primary, false);
    }

    case 'plan':
      return header('list-todo', tool.label, tool.text, false);

    case 'subagent':
      // The target is an opaque agent id the panel never shows elsewhere.
      if (tool.action === 'message') { return header('send', tool.label, 'Sent to subagent', false); }
      return header('bot', tool.label, tool.agent ?? tool.summary ?? tool.target ?? '', false);

    case 'mcp': {
      // The row's label is `MCP` and the server sits beside it, so `primary` is the tool's own name; the panel's
      // send_message differs only in its glyph, and its recipient is in the expanded parameters.
      if (tool.tool === 'marcode__send_message') { return header('send', tool.label, tool.tool, false); }
      // The nested subagent card below it carries the task and the result; this one is just the call.
      if (tool.tool === 'marcode__spawn_subagent') { return header('bot', tool.label, tool.tool, false); }
      return header('wrench', 'Call', tool.tool, false);
    }

    case 'other':
      return header('wrench', tool.label, tool.fields?.[0]?.value ?? otherTarget(tool.raw), true);

    case 'image':
      return header('image', tool.label, tool.note ?? '', false);

    case 'spawn':
      return header('bot', tool.label, `${tool.mode} session in ${tool.cwd}`, false);
  }
}

function editBlocks(file: FileEdit): ToolBlock[] {
  const blocks: ToolBlock[] = [{ kind: 'path', path: file.path }];
  const pathBlock = blocks[0] as Extract<ToolBlock, { kind: 'path' }>;
  // A `create` is what the glyph already says (file-plus), and `modify` is
  // the assumed default everywhere else in this card — but a `delete` with
  // no diff body left renders as a pen glyph over an empty box, visually
  // identical to a no-op modify, unless it is named here.
  if (file.op !== 'modify') { blocks.push({ kind: 'field', label: 'op', value: file.op }); }
  const lines: string[] = [];
  for (const edit of file.edits ?? []) {
    if (edit.before !== undefined) {
      lines.push(...edit.before.split('\n').map((line) => `-${line}`));
    }
    if (edit.after !== undefined) {
      lines.push(...edit.after.split('\n').map((line) => `+${line}`));
    }
  }
  if (file.unifiedDiff) { lines.push(...diffBodyLines(file.unifiedDiff)); }
  // A rename- or mode-only change has headers and no body left after
  // stripping them; an empty diff block is an empty bordered box.
  // Only a lone, hunk-bearing patch can be handed to a real diff renderer; mixed sources have no single patch.
  const unified = !file.edits?.length && file.unifiedDiff && /^@@/m.test(file.unifiedDiff) ? file.unifiedDiff : undefined;
  const added = lines.filter((line) => line.startsWith('+')).length;
  const removed = lines.filter((line) => line.startsWith('-')).length;
  if (added + removed > 0) { pathBlock.hint = `+${added} −${removed}`; }
  if (lines.length > 0) { blocks.push(unified === undefined ? { kind: 'diff', lines } : { kind: 'diff', lines, unified }); }
  if (file.replaceAll) {
    blocks.push({ kind: 'field', label: 'scope', value: 'all occurrences' });
  }
  return blocks;
}

const PATH_KEYS = new Set([
  'path', 'file', 'filePath', 'file_path', 'filepath', 'filename',
  'parentDir', 'parent_dir', 'directory', 'dir', 'cwd', 'workingDirectory', 'working_directory',
]);
const DIRECTORY_PATH_KEYS = new Set([
  'parentDir', 'parent_dir', 'directory', 'dir', 'cwd', 'workingDirectory', 'working_directory',
]);

/**
 * ACP permission fallbacks can arrive before the associated tool call and only
 * expose a vendor-shaped object such as `{ filepath, parentDir }`. Pull paths
 * out of that otherwise opaque input so the approval names a location instead
 * of making the user read JSON. The rest of a flat payload is rendered as
 * labelled scalar arguments; only nested data remains in the JSON fallback.
 */
function otherBlocks(raw: unknown): { blocks: ToolBlock[]; remainder: unknown } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { blocks: [], remainder: raw };
  }

  const remainder: Record<string, unknown> = {};
  const blocks: ToolBlock[] = [];
  for (const [key, value] of Object.entries(raw)) {
    if (PATH_KEYS.has(key) && typeof value === 'string' && value.length > 0) {
      blocks.push({ kind: 'path', path: value, ...(DIRECTORY_PATH_KEYS.has(key) ? { hint: 'directory' } : {}) });
    } else if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      blocks.push({ kind: 'field', label: key.replace(/([a-z])([A-Z])/g, '$1 $2').replaceAll('_', ' '), value: String(value) });
    } else {
      remainder[key] = value;
    }
  }
  return { blocks, remainder };
}

export function describeInput(tool: ToolCall): ToolBlock[] {
  const blocks: ToolBlock[] = [];

  switch (tool.kind) {
    case 'command':
      // The skill identity leads in the header, but the raw command that
      // actually ran must still be reachable here, not hidden behind it.
      if (tool.skill) { blocks.push({ kind: 'field', label: 'skill', value: tool.skill }); }
      if (tool.note) { blocks.push({ kind: 'note', text: tool.note }); }
      if (tool.command) { blocks.push({ kind: 'command', text: tool.command }); }
      if (tool.cwd) { blocks.push({ kind: 'path', path: tool.cwd }); }
      if (tool.timeoutMs) {
        blocks.push({ kind: 'field', label: 'timeout', value: `${tool.timeoutMs / 1000}s` });
      }
      if (tool.background) {
        blocks.push({ kind: 'field', label: 'mode', value: 'background' });
      }
      break;

    case 'file-edit':
      for (const file of tool.files) { blocks.push(...editBlocks(file)); }
      break;

    case 'file-read': {
      const hint = tool.range
        ? `lines ${tool.range.offset}–${tool.range.limit === undefined
            ? 'end' : tool.range.offset + tool.range.limit}`
        : tool.pages ? `pages ${tool.pages}` : undefined;
      blocks.push({ kind: 'path', path: tool.path, ...(hint ? { hint } : {}) });
      break;
    }

    case 'search':
      if (tool.pattern) { blocks.push({ kind: 'command', text: tool.pattern }); }
      if (tool.scope) { blocks.push({ kind: 'path', path: tool.scope }); }
      for (const filter of tool.filters ?? []) { blocks.push({ kind: 'field', ...filter }); }
      break;

    case 'web':
      if (tool.query) { blocks.push({ kind: 'field', label: 'query', value: tool.query }); }
      if (tool.url) { blocks.push({ kind: 'field', label: 'url', value: tool.url }); }
      if (tool.note) { blocks.push({ kind: 'note', text: tool.note }); }
      break;

    case 'todos':
      if (tool.items.length > 0) { blocks.push({ kind: 'todos', items: [...tool.items] }); }
      break;

    case 'plan':
      if (tool.path) { blocks.push({ kind: 'path', path: tool.path, hint: 'Markdown plan' }); }
      blocks.push({ kind: 'lines', text: tool.text, tone: 'output' });
      break;

    case 'subagent':
      if (tool.summary) { blocks.push({ kind: 'note', text: tool.summary }); }
      if (tool.agent) { blocks.push({ kind: 'field', label: 'agent', value: tool.agent }); }
      if (tool.target && tool.action !== 'message') {
        blocks.push({ kind: 'field', label: 'to', value: tool.target });
      }
      if (tool.model) { blocks.push({ kind: 'field', label: 'model', value: tool.model }); }
      if (tool.isolation) {
        blocks.push({ kind: 'field', label: 'isolation', value: tool.isolation });
      }
      for (const field of tool.fields ?? []) { blocks.push({ kind: 'field', ...field }); }
      // The brief is the whole point of the card — a subagent's transcript is
      // not in this panel, so this is the only place its instructions appear.
      if (tool.prompt) { blocks.push({ kind: 'lines', text: tool.prompt, tone: 'output' }); }
      break;

    case 'mcp':
      if (tool.tool === 'marcode__send_message') {
        // The header is the bare tool name; who it went to is a parameter here, and the message is shown whole.
        const { text, ...params } = tool.input ?? {};
        blocks.push(...mcpArguments(params));
        if (typeof text === 'string' && text) { blocks.push({ kind: 'note', text }); }
        break;
      }
      if (tool.server) { blocks.push({ kind: 'field', label: 'server', value: tool.server }); }
      if (tool.tool) { blocks.push({ kind: 'field', label: 'tool', value: tool.tool }); }
      blocks.push(...mcpArguments(tool.input));
      break;

    case 'other': {
      for (const field of tool.fields ?? []) { blocks.push({ kind: 'field', ...field }); }
      const other = otherBlocks(tool.raw);
      blocks.push(...other.blocks);
      const { remainder } = other;
      const empty = remainder === null || remainder === undefined
        || (typeof remainder === 'object' && Object.keys(remainder as object).length === 0);
      if (!empty) { blocks.push({ kind: 'json', text: safeStringify(remainder) }); }
      break;
    }

    case 'image':
      if (tool.note) { blocks.push({ kind: 'note', text: tool.note }); }
      break;

    case 'spawn':
      blocks.push({ kind: 'field', label: 'mode', value: tool.mode });
      blocks.push({ kind: 'path', path: tool.cwd });
      blocks.push({ kind: 'lines', text: tool.prompt, tone: 'output' });
      break;
  }

  return blocks;
}

// Colour escapes from a shell are control bytes to a card; they would print as boxes.
const ANSI = /\[[0-9;?]*[ -/]*[@-~]/g;

function describeJson(value: unknown): ToolBlock[] {
  if (!Array.isArray(value)) { return [{ kind: 'json', text: safeStringify(value) }]; }
  const images: ToolBlock[] = [];
  const rest: unknown[] = [];
  for (const block of value) {
    if (isToolImageRef(block)) { images.push({ kind: 'image-ref', ref: block }); continue; }
    const inline = inlineImage(block);
    if (inline) { images.push({ kind: 'image', dataUri: `data:${inline.mediaType};base64,${inline.data}` }); } else { rest.push(block); }
  }
  return images.length > 0 && rest.length === 0 ? images : [...images, { kind: 'json', text: safeStringify(images.length > 0 ? rest : value) }];
}

export function describeOutput(
  kind: ToolCall['kind'],
  rawOutput: ToolOutput | undefined,
  state: 'running' | 'ok' | 'error',
): ToolBlock[] {
  if (state === 'running') { return []; }
  const output = rawOutput?.kind === 'text' ? { ...rawOutput, text: rawOutput.text.replace(ANSI, '') } : rawOutput;

  // An edit or a todo update that succeeds silently has nothing to report; its input already shows the change.
  // The SDK's own "The file … has been updated successfully" sentence restates the diff already shown.
  const editAck = kind === 'file-edit' && output?.kind === 'text' && /^The file .* has been (updated|created|overwritten) successfully/i.test(output.text.trim());
  const silentOk = state === 'ok' && (kind === 'file-edit' || kind === 'todos');
  if (silentOk && (output === undefined || output.kind === 'none' || (output.kind === 'text' && (output.text.trim().length === 0 || editAck)))) { return []; }

  if (output === undefined || output.kind === 'none') {
    return state === 'error'
      ? [{ kind: 'note', text: 'Failed with no output.' }]
      : [{ kind: 'note', text: 'No output.' }];
  }

  if (output.kind === 'plan') {
    const blocks: ToolBlock[] = [];
    if (output.filePath) { blocks.push({ kind: 'path', path: output.filePath, hint: 'Markdown plan' }); }
    if (output.plan) { blocks.push({ kind: 'lines', text: output.plan, tone: 'output' }); }
    return blocks.length > 0 ? blocks : [{ kind: 'note', text: 'Plan approved.' }];
  }

  if (output.kind === 'json') { return describeJson(output.value); }

  if (output.kind === 'image') { return [{ kind: 'image', dataUri: output.dataUri }]; }

  if (output.text.trim().length === 0) {
    return state === 'error'
      ? [{ kind: 'note', text: 'Failed with no output.' }]
      : [{ kind: 'note', text: 'No output.' }];
  }

  if (state === 'error') { return [{ kind: 'lines', text: output.text, tone: 'error' }]; }

  const tone = kind === 'file-read' || kind === 'search' ? 'code' : 'output';
  return [{ kind: 'lines', text: output.text, tone }];
}

function hostOf(url: string | undefined): string | undefined {
  if (!url) { return undefined; }
  // `URL` would throw on a model-generated non-URL, and this runs in render.
  const match = /^[a-z]+:\/\/([^/?#]+)/i.exec(url);
  return match ? match[1] : url;
}

/**
 * Strips a unified diff's `---`/`+++` file headers and `@@` hunk headers,
 * keeping only the body lines — already prefixed with `' '`/`'+'`/`'-'` by
 * the unified-diff format itself, which is exactly what the `diff` block
 * wants.
 *
 * This has to be positional, not prefix-matching: a deleted or added line
 * can itself start with `--`/`++` (CSS custom properties — `-color-primary`
 * with the diff's own `-`/`+` glued on reads as `--color-primary` — SQL/Lua
 * `--` comments, C-style `++i`), so a bare `startsWith('---')` over every
 * line drops real content. `---`/`+++` only ever appear in the file header,
 * before the first `@@` hunk header; once a hunk has started, every
 * remaining line is body, and only further `@@` lines are stripped.
 */
function diffBodyLines(diff: string): string[] {
  const body: string[] = [];
  let seenHunk = false;
  for (const line of diff.split('\n')) {
    if (line.length === 0) { continue; } // typically a trailing newline, never real content
    if (line.startsWith('@@')) { seenHunk = true; continue; }
    if (!seenHunk && (line.startsWith('---') || line.startsWith('+++'))) { continue; }
    body.push(line);
  }
  return body;
}

/**
 * What a settled call came to, in a few characters for its row: the size of an
 * edit (`+12 −3`), or how much a call printed (`80 lines`). Empty when there
 * is nothing worth a glance; a failed call says so on its own.
 */
export function describeOutcome(tool: ToolCall, output: ToolOutput | undefined, state: 'running' | 'ok' | 'error'): string {
  if (state !== 'ok') { return ''; }
  if (tool.kind === 'file-edit') {
    let added = 0;
    let removed = 0;
    for (const file of tool.files) {
      for (const edit of file.edits ?? []) {
        if (edit.after !== undefined) { added += edit.after.split('\n').length; }
        if (edit.before !== undefined) { removed += edit.before.split('\n').length; }
      }
      for (const line of file.unifiedDiff ? diffBodyLines(file.unifiedDiff) : []) {
        if (line.startsWith('+')) { added += 1; } else if (line.startsWith('-')) { removed += 1; }
      }
    }
    return added + removed > 0 ? `+${added} −${removed}` : '';
  }
  if (tool.kind === 'command' || tool.kind === 'search' || tool.kind === 'file-read' || tool.kind === 'mcp') {
    if (output?.kind !== 'text') { return ''; }
    const lines = output.text.replace(/\n+$/, '').split('\n').length;
    return output.text.trim() !== '' && lines > 1 ? `${lines} lines` : '';
  }
  return '';
}
