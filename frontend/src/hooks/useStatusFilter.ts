import { useMemo } from 'react';
import type { Chore } from '@customTypes/SharedTypes';
import { choreStatusBucket, type StatusBucket } from '@utils/choreStatusCounts';

// `today` is a dependency so a chore that changes bucket at household midnight leaves the list.
export function useStatusFilter<T extends Pick<Chore, 'dateLastCompleted' | 'frequency'>>(
  chores: T[],
  status: StatusBucket | null,
  today: Date,
  timezone: string,
): T[] {
  return useMemo(() => {
    if (status === null) return chores;
    return chores.filter((chore) => choreStatusBucket(chore, today, timezone) === status);
  }, [chores, status, today, timezone]);
}
