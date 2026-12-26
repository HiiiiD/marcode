# UI harness

Screenshot and DOM checks of the real webview bundle in a plain browser, outside VS Code. Build the bundle first: `node esbuild.js`.

## Fixture mode (static replay of your real sessions)

```
node scripts/ui-harness/build-fixture.mjs      # reads the current workspace's sessions into .ui-harness/fixture.json
node scripts/ui-harness/serve.mjs 4173         # http://127.0.0.1:4173/?theme=dark&w=960&open=<ids>&o=vertical|horizontal
node scripts/ui-harness/serve.mjs 4174 <distDir>   # same page against another build, for before/after
```

`window.__send(msg)` injects a host message; `window.__posted` lists what the webview sent.

## Live mode (a real host, scripted agent)

```
npx tsx scripts/ui-harness/live-bridge.ts 4175   # http://127.0.0.1:4175/live?theme=dark
```

Boots the same `createHost` the daemon runs, in a throwaway `MARCODE_HOME`, with the scripted `FakeProvider`, and
bridges it to the page (`POST /post`, server-sent `/events`). Nothing from your real workspace or account is used.
Create a session with `window.__post({ t: 'create-session', providerId: 'fake', cwd: '', model: 'fake-large', effort: 'medium', mode: 'default' })`,
then `window.__post({ t: 'send', id, text })`. Put `scenario:<name>` in the prompt:

| name | what it plays |
|---|---|
| `slow` | thinking gap, a 4s Bash call, another gap, streamed text |
| `quiet` | a 65s silence, then an answer (shows the quiet clock) |
| `permission` | a pending `git push --force` approval |
| `error` | the provider fails mid-turn |

Any other prompt answers "ok" at once. Stop and Allow/Deny work as in the real panel.

## Stream benchmark (keystroke delay while a fleet streams)

```
node esbuild.js --production      # the dev build carries React's dev checks and measures those instead
node scripts/ui-harness/stream-bench.mjs --panes 6 --rate 30 --history 600 --throttle 4
```

Synthetic sessions stream Markdown and tool calls into the real bundle in headless Chrome while real key events type into
one composer. Prints key-to-paint p50/p95/max, main-thread load and long tasks as one JSON line. `--dist <dir>` measures
another build, `--throttle` slows the CPU, `--reduced-motion` turns the animations off, `--follow` counts frames painted off the bottom,
`--scroll-up` checks a reader who scrolled up is left alone, `--profile` lists the hottest
functions, `--trace` the browser work (style, layout, paint). Uses Playwright's cached headless shell, or `CHROME=/path/to/chrome`.
