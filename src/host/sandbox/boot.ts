import { RESTART_EXIT_CODE } from '../../machine/login-item';
import { IDLE_MINUTES, type SandboxConfig } from '../../sandbox/config';
import { bootScript } from '../../sandbox/scripts';
import type { SandboxFacts } from '../../sandbox/types';

/** A provider starts nothing by itself, so this runs after every start of a machine. */
export const boot = ({ stopSelf }: Pick<SandboxFacts, 'stopSelf'>, { idleMinutes = IDLE_MINUTES }: Pick<SandboxConfig, 'idleMinutes'>): string =>
  bootScript({ ...(stopSelf ? { stopSelf } : {}), restartCode: RESTART_EXIT_CODE, idleMinutes });
