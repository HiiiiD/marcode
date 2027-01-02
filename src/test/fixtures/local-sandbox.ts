import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { RunRequest, RunResult, SandboxFacts, SandboxProvider, SandboxState, SandboxStatus } from '../../sandbox/types';
import { tmpDir } from './git-repos';

/** What a Linux machine has and a developer's Mac does not. */
const STUBS: Record<string, string> = {
  sudo: 'shift $([ "$1" = -n ] && echo 1 || echo 0); exec "$@"',
  uname: '[ "$1" = -m ] && echo x86_64 || echo "Linux x86_64"',
  getconf: 'echo "glibc 2.39"',
  curl: 'case "$*" in *https://*) exit 0;; esac; exec /usr/bin/curl "$@"',
  flock: 'shift 3; exec "$@"',
  setsid: 'exec "$@"',
};

interface Box { id: string; key: string; name: string; home: string; state: SandboxState }

/** A provider whose machines are folders on this one: the contract without an account. Needs bash. */
export class LocalSandboxes implements SandboxProvider {
  readonly label = 'Local';
  readonly boxes: Box[] = [];
  private made = 0;
  /** Rules to break, for the tests of the check itself. */
  broken = new Set<'key' | 'sudo' | 'files' | 'delete' | 'find' | 'text' | 'late'>();

  /** Runs on a new machine's home before anything else does. */
  furnish?: (home: string) => Promise<void>;

  async describe(): Promise<SandboxFacts> { return { account: 'local', logins: [], stopSelf: 'touch "$HOME/.stop"; pkill -9 -f "$HOME"' }; }

  async create({ key, name }: { key: string; name: string }): Promise<{ id: string }> {
    const known = this.broken.has('key') ? undefined : this.boxes.find((b) => b.key === key);
    if (known) { return { id: known.id }; }
    const id = `box${++this.made}`;
    const home = await tmpDir('mar-box-');
    await fs.mkdir(path.join(home, '.bin'));
    for (const [tool, script] of Object.entries(STUBS)) {
      await fs.writeFile(path.join(home, '.bin', tool), `#!/bin/bash\n${tool === 'sudo' && this.broken.has('sudo') ? 'exit 1' : script}\n`, { mode: 0o755 });
    }
    const box: Box = { id, key, name, home, state: 'running' };
    await this.furnish?.(home);
    this.boxes.push(box);
    return { id: box.id };
  }

  async find({ key }: { key: string }): Promise<{ id: string } | undefined> {
    const known = this.broken.has('find') ? undefined : this.boxes.find((b) => b.key === key);
    return known && { id: known.id };
  }

  async run(id: string, { command, stdin = '' }: RunRequest): Promise<RunResult> {
    const box = this.box(id);
    if (box.state !== 'running') { throw new Error('The machine is not running.'); }
    return new Promise((resolve, reject) => {
      const child = spawn('bash', ['-c', command], { cwd: box.home, env: { HOME: box.home, PATH: `${box.home}/.bin:${process.env.PATH}`, MARCODE_LEFTOVER_ROOTS: box.home } });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => { stdout += String(d); });
      child.stderr.on('data', (d) => { stderr += String(d); });
      child.on('error', reject);
      child.on('close', (code) => { resolve({ exitCode: code ?? 1, stdout, stderr }); });
      child.stdin.on('error', () => { /* a command that does not read it */ });
      child.stdin.end(this.broken.has('text') ? stdin.replace(/\r\n/g, '\n') : stdin);
    });
  }

  async status(id: string): Promise<SandboxStatus> {
    const box = this.boxes.find((b) => b.id === id);
    if (!box) { return { state: 'gone' }; }
    await this.stoppedItself(box);
    return { state: box.state };
  }

  /** What stops a machine from inside it cannot reach this object, so it is found out. */
  private async stoppedItself(box: Box): Promise<void> {
    const stop = path.join(box.home, '.stop');
    if (!await fs.stat(stop).then(() => true, () => false)) { return; }
    this.kill(box);
    await fs.rm(stop, { force: true });
    box.state = 'stopped';
  }

  async start(id: string): Promise<void> {
    const box = this.box(id);
    await this.stoppedItself(box);
    if (this.broken.has('files')) { await fs.rm(path.join(box.home, 'marcode-check.txt'), { force: true }); }
    box.state = 'running';
  }

  async stop(id: string): Promise<void> {
    const box = this.box(id);
    this.kill(box);
    box.state = 'stopped';
  }

  /** What still runs in it: everything there has its home in its command line. */
  private kill(box: Box): void { spawnSync('pkill', ['-9', '-f', box.home]); }
  clear(): void { for (const box of this.boxes.splice(0)) { this.kill(box); } }

  async delete(id: string): Promise<void> {
    const at = this.boxes.findIndex((b) => b.id === id);
    if (at < 0 || this.broken.has('late')) { return; }
    if (this.broken.has('delete')) { throw new Error('Deleting is broken today.'); }
    this.kill(this.boxes[at]);
    this.boxes.splice(at, 1);
  }

  private box(id: string): Box {
    const box = this.boxes.find((b) => b.id === id);
    if (!box) { throw new Error('The machine is gone.'); }
    return box;
  }
}
