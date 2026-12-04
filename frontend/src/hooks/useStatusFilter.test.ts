import { describe, it, expect } from 'vitest';
import { renderHook } from '@testing-library/react';
import type { Chore } from '@customTypes/SharedTypes';
import { useStatusFilter } from './useStatusFilter';

const chore = (id: number, dateLastCompleted: string, frequency: number): Chore => ({
  id,
  name: `Chore ${id}`,
  roomId: 1,
  dateLastCompleted: new Date(dateLastCompleted),
  duration: 5,
  frequency,
});

const today = new Date('2026-07-01T12:00:00.000Z');
// done today, due soon, overdue, uncounted green.
const chores = [
  chore(1, '2026-07-01T00:00:00.000Z', 7),
  chore(2, '2026-06-29T00:00:00.000Z', 2),
  chore(3, '2026-06-01T00:00:00.000Z', 7),
  chore(4, '2026-06-30T00:00:00.000Z', 30),
];

describe('useStatusFilter', () => {
  it('returns the same array when no status is set', () => {
    const { result } = renderHook(() => useStatusFilter(chores, null, today, 'UTC'));
    expect(result.current).toBe(chores);
  });

  it('keeps only the chores in the selected bucket and never an uncounted chore', () => {
    const ids = (status: 'done' | 'dueSoon' | 'overdue') =>
      renderHook(() => useStatusFilter(chores, status, today, 'UTC')).result.current.map((c) => c.id);
    expect(ids('done')).toEqual([1]);
    expect(ids('dueSoon')).toEqual([2]);
    expect(ids('overdue')).toEqual([3]);
  });

  it('re-buckets when the day changes', () => {
    const { result, rerender } = renderHook(({ day }) => useStatusFilter(chores, 'overdue', day, 'UTC'), {
      initialProps: { day: today },
    });
    expect(result.current.map((c) => c.id)).toEqual([3]);
    rerender({ day: new Date('2026-07-02T12:00:00.000Z') });
    expect(result.current.map((c) => c.id)).toEqual([2, 3]);
  });
});
