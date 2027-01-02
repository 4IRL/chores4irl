import { describe, it, expect } from 'vitest';
import type { Chore } from '@customTypes/SharedTypes';
import { choreRowLabel } from './choreRowLabel';

const DAY = new Date('2026-07-01T12:00:00.000Z');

function choreDone(iso: string, frequency: number, name = 'Vacuum'): Chore {
  return { id: 1, name, roomId: 1, dateLastCompleted: new Date(iso), duration: 20, frequency };
}

describe('choreRowLabel', () => {
  it('says "today" for a chore done today, with no status word for urgency', () => {
    expect(choreRowLabel(choreDone('2026-07-01T00:00:00.000Z', 7), DAY, 'UTC')).toBe(
      'Vacuum, on track, last done today',
    );
  });

  it('uses the singular for one day', () => {
    expect(choreRowLabel(choreDone('2026-06-30T00:00:00.000Z', 30), DAY, 'UTC')).toBe(
      'Vacuum, on track, last done 1 day ago',
    );
  });

  it('uses the plural for several days and the overdue word past the frequency', () => {
    expect(choreRowLabel(choreDone('2026-06-21T00:00:00.000Z', 7), DAY, 'UTC')).toBe(
      'Vacuum, overdue, last done 10 days ago',
    );
  });

  it('says "due soon" when little of the period is left', () => {
    expect(choreRowLabel(choreDone('2026-06-29T00:00:00.000Z', 2, 'Mop'), DAY, 'UTC')).toBe(
      'Mop, due soon, last done 2 days ago',
    );
  });

  it('counts days on the household clock, not UTC', () => {
    // 23:30 UTC on Jun 30 is already Jul 1 in Tokyo: done today there, 1 day ago in UTC.
    const chore = choreDone('2026-06-30T23:30:00.000Z', 30);
    expect(choreRowLabel(chore, DAY, 'UTC')).toBe('Vacuum, on track, last done 1 day ago');
    expect(choreRowLabel(chore, DAY, 'Asia/Tokyo')).toBe('Vacuum, on track, last done today');
  });
});
