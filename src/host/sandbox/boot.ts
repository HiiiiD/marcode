import { RESTART_EXIT_CODE } from '../../machine/login-item';
import { bootScript } from '../../sandbox/scripts';
import type { SandboxFacts } from '../../sandbox/types';

/** A provider starts nothing by itself, so this runs after every start of a machine. */
export const boot = ({ stopSelf }: Pick<SandboxFacts, 'stopSelf'>): string => bootScript({ ...(stopSelf ? { stopSelf } : {}), restartCode: RESTART_EXIT_CODE });
