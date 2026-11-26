import type { Chore } from '@customTypes/SharedTypes';
import { classifyStatus } from './choreBarMath';
import { daysSinceInZone } from './choreSort';

export type StatusCounts = { done: number; dueSoon: number; overdue: number };

export type StatusBucket = 'done' | 'dueSoon' | 'overdue';

export function choreStatusBucket(
  chore: Pick<Chore, 'dateLastCompleted' | 'frequency'>,
  today: Date,
  timezone: string,
): StatusBucket | null {
  const daysSince = daysSinceInZone(today, chore.dateLastCompleted, timezone);
  // Completed today is only "done": it must never also count as due soon.
  if (daysSince === 0) return 'done';
  const status = classifyStatus(daysSince, chore.frequency);
  if (status === 'red') return 'overdue';
  if (status === 'orange') return 'dueSoon';
  return null;
}

export function choreStatusCounts(
  chores: Pick<Chore, 'dateLastCompleted' | 'frequency'>[],
  today: Date,
  timezone: string,
): StatusCounts {
  const counts: StatusCounts = { done: 0, dueSoon: 0, overdue: 0 };
  for (const chore of chores) {
    const bucket = choreStatusBucket(chore, today, timezone);
    if (bucket) counts[bucket] += 1;
  }
  return counts;
}
