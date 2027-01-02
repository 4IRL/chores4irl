import type { Chore } from '@customTypes/SharedTypes';
import { classifyStatus } from './choreBarMath';
import { daysSinceInZone } from './choreSort';

const STATUS_WORD = { red: 'overdue', orange: 'due soon', green: 'on track' } as const;

/** Accessible name of a chore row a link points at: "<name>, <status word>, last done <today|1 day ago|N days ago>". */
export function choreRowLabel(chore: Chore, day: Date, timezone: string): string {
  const daysSince = daysSinceInZone(day, chore.dateLastCompleted, timezone);
  const word = STATUS_WORD[classifyStatus(daysSince, chore.frequency)];
  const done = daysSince === 0 ? 'today' : `${daysSince} ${daysSince === 1 ? 'day' : 'days'} ago`;
  return `${chore.name}, ${word}, last done ${done}`;
}
