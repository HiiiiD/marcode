import { execFile, spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { writeFileAtomic } from '../shared/atomic-file';

/** `home` only when `MARCODE_HOME` is set: a login process does not see the shell's variables. */
export interface LoginItemSpec { program: string; home?: string }
export interface LoginItem {
  install(spec: LoginItemSpec): Promise<void>;
  remove(): Promise<void>;
  /** `remove` for the process it started: that one ends by itself, and stopping it halfway would leave the item behind. */
  forget(): Promise<void>;
  installed(): Promise<boolean>;
}
export type Exec = (command: string, args: string[]) => Promise<{ ok: boolean; err: string }>;
export interface LoginItemDeps {
  platform?: NodeJS.Platform; userHome?: string; uid?: number; exec?: Exec; start?: (program: string, args: string[]) => void; retryMs?: number;
}

/** The listener's "start me again"; a clean exit means it is not wanted any more. */
export const RESTART_EXIT_CODE = 75;

const LABEL = 'com.marcode.machine';
const UNIT = 'marcode-machine.service';
const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const RUN_VALUE = 'MarcodeMachine';

const run: Exec = (command, args) => new Promise((resolve) => {
  execFile(command, args, { windowsHide: true, timeout: 20_000 }, (err, _out, stderr) => {
    resolve(err ? { ok: false, err: stderr.trim() || err.message } : { ok: true, err: '' });
  });
});

const startDetached = (program: string, args: string[]): void => {
  const child = spawn(program, args, { detached: true, stdio: 'ignore', windowsHide: true, cwd: os.homedir() });
  child.on('error', () => { /* it starts at the next sign-in */ });
  child.unref();
};

const xml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const quoted = (s: string): string => `"${s.replace(/[\\"]/g, '\\$&').replace(/%/g, '%%')}"`;

const plist = ({ program, home }: LoginItemSpec): string => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(program)}</string>
    <string>machine</string>
    <string>serve</string>
  </array>
${home ? `  <key>EnvironmentVariables</key>
  <dict>
    <key>MARCODE_HOME</key>
    <string>${xml(home)}</string>
  </dict>
` : ''}  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
</dict>
</plist>
`;

const unit = ({ program, home }: LoginItemSpec): string => `[Unit]
Description=Marcode: lets your other devices reach this machine

[Service]
ExecStart=${quoted(program)} machine serve
${home ? `Environment=${quoted(`MARCODE_HOME=${home}`)}\n` : ''}Restart=on-failure
RestartSec=5
KillMode=process

[Install]
WantedBy=default.target
`;

const exists = (file: string): Promise<boolean> => fs.access(file).then(() => true, () => false);

export function loginItem(deps: LoginItemDeps = {}): LoginItem {
  const { platform = process.platform, userHome = os.homedir(), uid = process.getuid?.() ?? 0, exec = run, start = startDetached, retryMs = 500 } = deps;
  const must = async (command: string, args: string[]): Promise<void> => {
    const result = await exec(command, args);
    if (!result.ok) { throw new Error(result.err || `${command} failed`); }
  };
  const undoOnFailure = async (item: LoginItem, steps: () => Promise<void>): Promise<void> => {
    try { await steps(); } catch (err) {
      await item.remove().catch(() => { /* the first failure is the one to report */ });
      throw err;
    }
  };

  if (platform === 'win32') {
    const item: LoginItem = {
      // The Run key rather than a scheduled task: creating a logon task needs administrator rights.
      install: async ({ program }) => {
        await must('reg', ['add', RUN_KEY, '/v', RUN_VALUE, '/t', 'REG_SZ', '/d', `"${program}" machine serve --detach`, '/f']);
        start(program, ['machine', 'serve', '--detach']);
      },
      remove: async () => { if (await item.installed()) { await must('reg', ['delete', RUN_KEY, '/v', RUN_VALUE, '/f']); } },
      forget: () => item.remove(),
      installed: async () => (await exec('reg', ['query', RUN_KEY, '/v', RUN_VALUE])).ok,
    };
    return item;
  }

  if (platform === 'darwin') {
    const file = path.join(userHome, 'Library', 'LaunchAgents', `${LABEL}.plist`);
    const domain = `gui/${uid}`;
    const item: LoginItem = {
      install: (spec) => undoOnFailure(item, async () => {
        await writeFileAtomic(file, plist(spec));
        await exec('launchctl', ['bootout', `${domain}/${LABEL}`]);
        // Refused while launchd is still stopping the one `bootout` ended.
        const bootstrap = () => exec('launchctl', ['bootstrap', domain, file]);
        let started = await bootstrap();
        for (let left = 20; !started.ok && left > 0; left--) {
          await new Promise((r) => setTimeout(r, retryMs));
          started = await bootstrap();
        }
        if (!started.ok) { throw new Error(started.err || 'launchctl failed'); }
      }),
      remove: async () => {
        if (!(await exists(file))) { return; }
        await exec('launchctl', ['bootout', `${domain}/${LABEL}`]);
        await fs.rm(file, { force: true });
      },
      forget: () => fs.rm(file, { force: true }),
      installed: () => exists(file),
    };
    return item;
  }

  const file = path.join(userHome, '.config', 'systemd', 'user', UNIT);
  const item: LoginItem = {
    install: (spec) => undoOnFailure(item, async () => {
      await writeFileAtomic(file, unit(spec));
      await must('systemctl', ['--user', 'daemon-reload']);
      await must('systemctl', ['--user', 'enable', UNIT]);
      await must('systemctl', ['--user', 'restart', UNIT]);
    }),
    remove: async () => {
      if (!(await exists(file))) { return; }
      await exec('systemctl', ['--user', 'disable', '--now', UNIT]);
      await fs.rm(file, { force: true });
      await exec('systemctl', ['--user', 'daemon-reload']);
    },
    forget: async () => {
      if (!(await exists(file))) { return; }
      await exec('systemctl', ['--user', 'disable', UNIT]);
      await fs.rm(file, { force: true });
    },
    installed: () => exists(file),
  };
  return item;
}
