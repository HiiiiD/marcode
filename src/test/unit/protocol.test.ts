import * as assert from 'node:assert';
import { suite, test } from 'mocha';
import type {
  HostToWebview, ProviderInfo, SessionId, SessionState, StaleTree, TranscriptItem, UnavailableProvider,
  WebviewToHost,
} from '../../protocol/messages';
import type { StartOptions } from '../../providers/types';

function assertNever(x: never): never {
  throw new Error(`unhandled: ${JSON.stringify(x)}`);
}

function describeInbound(m: WebviewToHost): string {
  switch (m.t) {
    case 'ready': return 'ready';
    case 'create-session': return 'create-session';
    case 'set-visible': return 'set-visible';
    case 'set-layout': return 'set-layout';
    case 'close-session': return 'close-session';
    case 'delete-session': return 'delete-session';
    case 'send': return 'send';
    case 'interrupt': return 'interrupt';
    case 'cancel-queued': return 'cancel-queued';
    case 'request-handoff-panel': return 'request-handoff-panel';
    case 'hand-off': return 'hand-off';
    case 'dismiss-handoff': return 'dismiss-handoff';
    case 'take-back-session': return 'take-back-session';
    case 'retry-command': return 'retry-command';
    case 'discard-command': return 'discard-command';
    case 'set-effort': return 'set-effort';
    case 'set-permission-mode': return 'set-permission-mode';
    case 'set-include-context': return 'set-include-context';
    case 'rename-session': return 'rename-session';
    case 'attach-paste': return 'attach-paste';
    case 'attach-pick': return 'attach-pick';
    case 'attach-drop': return 'attach-drop';
    case 'attach-remove': return 'attach-remove';
    case 'open-attachment': return 'open-attachment';
    case 'request-tool-image': return 'request-tool-image';
    case 'request-attachment-path': return 'request-attachment-path';
    case 'attach-failed': return 'attach-failed';
    case 'reveal-file': return 'reveal-file';
    case 'set-model': return 'set-model';
    case 'permission-decision': return 'permission-decision';
    case 'question-answer': return 'question-answer';
    case 'load-more': return 'load-more';
    case 'request-context': return 'request-context';
    case 'mcp-open': return 'mcp-open';
    case 'mcp-add': return 'mcp-add';
    case 'mcp-remove': return 'mcp-remove';
    case 'mcp-reconnect': return 'mcp-reconnect';
    case 'mcp-sign-in': return 'mcp-sign-in';
    case 'restart-session': return 'restart-session';
    case 'recover-session': return 'recover-session';
    case 'open-file': return 'open-file';
    case 'answer-relocation': return 'answer-relocation';
    case 'cancel-relocation': return 'cancel-relocation';
    case 'fork-session': return 'fork-session';
    case 'start-side-chat': return 'start-side-chat';
    case 'close-side-chat': return 'close-side-chat';
    case 'promote-side-chat': return 'promote-side-chat';
    case 'merge-side-chat': return 'merge-side-chat';
    case 'request-bring-back': return 'request-bring-back';
    case 'bring-back': return 'bring-back';
    case 'request-stale-trees': return 'request-stale-trees';
    case 'remove-stale-tree': return 'remove-stale-tree';
    case 'request-fleet-diff': return 'request-fleet-diff';
    case 'request-branch-refs': return 'request-branch-refs';
    case 'open-review': return 'open-review';
    case 'open-fleet': return 'open-fleet';
    case 'expand-sidebar': return 'expand-sidebar';
    case 'set-viewport': return 'set-viewport';
    case 'focus-session': return 'focus-session';
    case 'focus-pane': return 'focus-pane';
    case 'promote-subagent': return 'promote-subagent';
    case 'set-pinned': return 'set-pinned';
    case 'mark-seen': return 'mark-seen';
    case 'set-draft': return 'set-draft';
    case 'request-history-summaries': return 'request-history-summaries';
    case 'open-history': return 'open-history';
    case 'open-fleet-subagent': return 'open-fleet-subagent';
    case 'open-file-diff': return 'open-file-diff';
    case 'refresh-catalog': return 'refresh-catalog';
    case 'refresh-usage': return 'refresh-usage';
    case 'open-settings': return 'open-settings';
    case 'login-provider': return 'login-provider';
    case 'open-external': return 'open-external';
    case 'export-table-csv': return 'export-table-csv';
    case 'export-image': return 'export-image';
    case 'file-search': return 'file-search';
    case 'agents-md-nudge-action': return 'agents-md-nudge-action';
    case 'set-favorite-models': return 'set-favorite-models';
    case 'save-preset': return 'save-preset';
    case 'delete-preset': return 'delete-preset';
    case 'replace-session': return 'replace-session';
    case 'memory-estimate': return 'memory-estimate';
    case 'request-memory-status': return 'request-memory-status';
    case 'memory-reindex': return 'memory-reindex';
    case 'memory-resummarize': return 'memory-resummarize';
    case 'memory-cancel': return 'memory-cancel';
    case 'run-shell': return 'run-shell';
    case 'cancel-shell': return 'cancel-shell';
    case 'open-plan': return 'open-plan';
    case 'sync-open': case 'sync-refresh': case 'sync-setup': case 'sync-join': case 'sync-pair':
    case 'sync-revoke': case 'sync-leave': case 'sync-forget': case 'sync-project': case 'sync-accept-work': case 'sync-sandbox': return m.t;
    case 'request-move-panel': case 'move-session': case 'take-over-session': return m.t;
    default: return assertNever(m);
  }
}

function describeOutbound(m: HostToWebview): string {
  switch (m.t) {
    case 'hydrate': return 'hydrate';
    case 'session-snapshot': return 'session-snapshot';
    case 'handoff-panel': return 'handoff-panel';
    case 'session-patch': return 'session-patch';
    case 'session-prepend': return 'session-prepend';
    case 'session-status': return 'session-status';
    case 'side-summary': return 'side-summary';
    case 'session-mcp': return 'session-mcp';
    case 'mcp-panel': return 'mcp-panel';
    case 'session-cache-window': return 'session-cache-window';
    case 'session-attachments': return 'session-attachments';
    case 'attachments-rejected': return 'attachments-rejected';
    case 'sessions-changed': return 'sessions-changed';
    case 'memory-progress': return 'memory-progress';
    case 'memory-status': return 'memory-status';
    case 'memory-estimate': return 'memory-estimate';
    case 'session-invocables': return 'session-invocables';
    case 'editor-context': return 'editor-context';
    case 'tool-image': return 'tool-image';
    case 'attachment-path': return 'attachment-path';
    case 'catalog': return 'catalog';
    case 'context-breakdown': return 'context-breakdown';
    case 'usage-windows': return 'usage-windows';
    case 'usage-refresh-done': return 'usage-refresh-done';
    case 'bring-back-plan': return 'bring-back-plan';
    case 'stale-trees': return 'stale-trees';
    case 'fleet-diff': return 'fleet-diff';
    case 'branch-refs': return 'branch-refs';
    case 'review-visibility': return 'review-visibility';
    case 'file-search-result': return 'file-search-result';
    case 'agents-md-nudge': return 'agents-md-nudge';
    case 'host-link': return 'host-link';
    case 'favorite-models': return 'favorite-models';
    case 'layout-changed': return 'layout-changed';
    case 'offer-rearrange': return 'offer-rearrange';
    case 'fleet-focus-subagent': return 'fleet-focus-subagent';
    case 'handoff-progress': return 'handoff-progress';
    case 'focus-pane': return 'focus-pane';
    case 'step-pane': return 'step-pane';
    case 'toggle-maximize-pane': return 'toggle-maximize-pane';
    case 'sync-panel': case 'sync-status': case 'open-sync': return m.t;
    case 'handoff-panel': case 'move-panel': case 'move-status': return m.t;
    default: return assertNever(m);
  }
}

suite('protocol', () => {
  test('inbound variants are exhaustively handled', () => {
    assert.strictEqual(describeInbound({ t: 'ready' }), 'ready');
    assert.strictEqual(describeInbound({ t: 'send', id: 's1', text: 'hi' }), 'send');
  });

  test('outbound variants are exhaustively handled', () => {
    assert.strictEqual(
      describeOutbound({ t: 'session-status', id: 's1', status: 'idle' }),
      'session-status',
    );
  });

  test('session-mcp is an outbound variant carrying a server list', () => {
    assert.strictEqual(
      describeOutbound({
        t: 'session-mcp',
        id: 's1',
        servers: [{ name: 'github', state: 'connected', toolCount: 12 }],
      }),
      'session-mcp',
    );
  });

  test('session-cache-window is an outbound variant carrying a warm/cold anchor', () => {
    assert.strictEqual(
      describeOutbound({
        t: 'session-cache-window',
        id: 's1',
        window: { anchorAt: 1000, ttlMs: 3_600_000 },
      }),
      'session-cache-window',
    );
  });

  test('open-fleet-subagent is an inbound variant carrying a target subagent', () => {
    assert.strictEqual(
      describeInbound({ t: 'open-fleet-subagent', sessionId: 's1' as SessionId, itemId: 't1' }),
      'open-fleet-subagent',
    );
  });

  test('fleet-focus-subagent is an outbound variant carrying a target subagent', () => {
    assert.strictEqual(
      describeOutbound({ t: 'fleet-focus-subagent', sessionId: 's1' as SessionId, itemId: 't1' }),
      'fleet-focus-subagent',
    );
  });

  test('the new editor-context messages are part of the unions', () => {
    const toHost: WebviewToHost[] = [
      { t: 'set-include-context', id: 's1', on: false },
      { t: 'reveal-file', path: 'src/a.ts', startLine: 12 },
      { t: 'reveal-file', path: 'src/a.ts' },
    ];
    const toWebview: HostToWebview[] = [
      { t: 'editor-context', ctx: null },
      { t: 'editor-context', ctx: { path: 'src/a.ts', languageId: 'typescript' } },
    ];
    assert.strictEqual(toHost.length, 3);
    assert.strictEqual(toWebview.length, 2);
  });

  test('a context reply carries its session id alongside a result union', () => {
    assert.strictEqual(
      describeOutbound({
        t: 'context-breakdown', id: 's1',
        result: {
          ok: true,
          breakdown: {
            systemPercent: 12, memoryPercent: 4, conversationPercent: 27, freePercent: 57,
            memoryFiles: [],
          },
        },
      }),
      'context-breakdown',
    );
  });

  test('usage-windows carries a provider id and a plain window set, with no result union', () => {
    assert.strictEqual(
      describeOutbound({
        t: 'usage-windows', providerId: 'claude',
        windows: [{ id: 'five-hour', label: 'Session (5h)', usedPercent: 62 }],
      }),
      'usage-windows',
    );
  });

  test('a refused bring-back says whether the door should exist at all', () => {
    const toHost: WebviewToHost[] = [
      { t: 'request-bring-back', id: 's1' },
      { t: 'bring-back', id: 's1' },
    ];
    assert.strictEqual(toHost.length, 2);
    assert.strictEqual(
      describeOutbound({
        t: 'bring-back-plan', id: 's1',
        plan: { ok: false, reason: 'not a worktree', isWorktree: false },
      }),
      'bring-back-plan',
    );
    assert.strictEqual(
      describeOutbound({
        t: 'bring-back-plan', id: 's1',
        plan: { ok: true, branch: 'feat-x', worktree: '/t/feat-x', mainRoot: '/repo' },
      }),
      'bring-back-plan',
    );
  });

  test('the stale-tree sweep is panel-wide, and a row says who owns it', () => {
    // Neither inbound message carries a SessionId, and that is the point:
    // the sweep spans every session's directories at once, and a directory
    // nobody is sitting in has no session to address it to.
    const toHost: WebviewToHost[] = [
      { t: 'request-stale-trees' },
      { t: 'remove-stale-tree', path: '/repo/trees/feat-x' },
    ];
    assert.strictEqual(toHost.length, 2);
    const trees: StaleTree[] = [
      { path: '/repo/trees/feat-x', branch: 'feat-x', clean: true, sessionId: 's1' },
      { path: '/repo/trees/old', branch: 'old', clean: false, reason: 'uncommitted changes' },
    ];
    assert.strictEqual(trees[1].sessionId === undefined, true);
    assert.strictEqual(describeOutbound({ t: 'stale-trees', trees }), 'stale-trees');
  });

  test('a user item can carry an editor context', () => {
    const item: TranscriptItem = {
      id: 'u1', ts: 1, role: 'user', text: 'hi',
      context: {
        path: 'src/a.ts',
        languageId: 'typescript',
        selection: {
          ranges: [{ startLine: 1, endLine: 2, text: 'x' }],
          truncated: false,
        },
      },
    };
    assert.strictEqual(item.role, 'user');
  });

  test('the review base-ref picker rides request-fleet-diff overrides and branch-refs', () => {
    const toHost: WebviewToHost[] = [
      { t: 'request-fleet-diff', overrides: { '/repo': 'develop' } },
      { t: 'request-branch-refs', root: '/repo' },
    ];
    assert.strictEqual(toHost.length, 2);
    assert.strictEqual(
      describeOutbound({ t: 'branch-refs', root: '/repo', refs: ['main', 'origin/develop'] }),
      'branch-refs',
    );
  });

  test('ProviderInfo and UnavailableProvider carry an optional loginKind', () => {
    const info: ProviderInfo = {
      id: 'claude-work', displayName: 'Claude (work)', models: [], permissionModes: [],
      loginKind: 'none',
    };
    const unavailable: UnavailableProvider = {
      id: 'claude-work', displayName: 'Claude (work)', reason: 'x', loginKind: 'oauth',
    };
    assert.strictEqual(info.loginKind, 'none');
    assert.strictEqual(unavailable.loginKind, 'oauth');
  });
});

suite('cross-session messaging protocol shapes', () => {
  test('SessionState carries an optional name', () => {
    const state: SessionState = {
      id: 's1', providerId: 'claude', model: 'sonnet', title: 'Untitled', name: 'a',
      cwd: '/tmp', status: 'idle', permissionMode: 'default', includeEditorContext: true,
      resumeTokens: {}, createdAt: 0, updatedAt: 0,
    };
    assert.strictEqual(state.name, 'a');
  });

  test('a user transcript item can carry a from sender', () => {
    const item: TranscriptItem = {
      id: 'u1', ts: 0, role: 'user', text: 'hi', from: { sessionId: 's2', name: 'b' },
    };
    assert.strictEqual(item.role === 'user' && item.from?.name, 'b');
  });

  test('rename-session is a WebviewToHost message', () => {
    const msg: WebviewToHost = { t: 'rename-session', id: 's1', name: 'a' };
    assert.strictEqual(msg.t, 'rename-session');
  });

  test('StartOptions carries a sessionId', () => {
    const opts: StartOptions = { cwd: '/tmp', permissionMode: 'default', sessionId: 's1' };
    assert.strictEqual(opts.sessionId, 's1');
  });
});
