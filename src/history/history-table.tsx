import { Table, TableBody, TableCell, TableRow } from '@/components/ui/table';
import { cn } from '@/lib/utils';
import { deviceLabel } from '../client-core/device-label';
import { HistoryRow } from './history-row';
import type { DeviceGroup, HistoryGroups } from './history-rows';

function GroupLabel({ label, count, online }: { label: string; count: number; online?: boolean }) {
  return (
    <TableRow>
      <TableCell colSpan={3} className="bg-muted/40 py-1 text-xs font-medium text-muted-foreground">
        {online !== undefined && (
          <span
            aria-hidden
            className={cn('mr-2 inline-block size-2 rounded-full align-middle', online ? 'bg-git-added' : 'border border-muted-foreground')}
          />
        )}
        {label}
        <span className="ml-2 tabular-nums">{count}</span>
      </TableCell>
    </TableRow>
  );
}

function DeviceRows({ group }: { group: DeviceGroup }) {
  return (
    <>
      <GroupLabel label={deviceLabel(group)} count={group.sessions.length} online={group.online} />
      {group.newerFormat && (
        <TableRow className="hover:bg-transparent">
          <TableCell colSpan={3} className="whitespace-normal text-xs text-muted-foreground">
            {`A newer Marcode on ${group.deviceName} wrote data this one can't read; update.`}
          </TableCell>
        </TableRow>
      )}
      {group.sessions.map((s) => <HistoryRow key={s.id} session={s} />)}
    </>
  );
}

export function HistoryTable({ groups }: { groups: HistoryGroups }) {
  const { pinned, rest, devices } = groups;
  return (
    <Table>
      <TableBody>
        {pinned.length > 0 && <GroupLabel label="Pinned" count={pinned.length} />}
        {pinned.map((s) => <HistoryRow key={s.id} session={s} />)}
        {(pinned.length > 0 || devices.length > 0) && rest.length > 0 && <GroupLabel label="Sessions" count={rest.length} />}
        {rest.map((s) => <HistoryRow key={s.id} session={s} />)}
        {devices.map((g) => <DeviceRows key={g.deviceId} group={g} />)}
      </TableBody>
    </Table>
  );
}
