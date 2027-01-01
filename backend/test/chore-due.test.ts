import { describe, it, expect } from 'vitest';
import { fromZonedTime } from 'date-fns-tz';
import { computeChoreStages, DUE_SOON_RATIO } from '../src/chore-due.js';

type Iso = { dueSoon: string; due: string | null; overdue: string };

function stagesIso(completed: string | Date, frequency: number, timezone: string): Iso | null {
  const s = computeChoreStages({ dateLastCompleted: completed, frequency }, timezone);
  if (s === null) return null;
  return {
    dueSoon: s.dueSoon.toISOString(),
    due: s.due === null ? null : s.due.toISOString(),
    overdue: s.overdue.toISOString(),
  };
}

const LA = 'America/Los_Angeles';
const DONE = '2027-01-10T15:30:00Z';

describe('computeChoreStages', () => {
  it('exports the client due-soon ratio', () => {
    expect(DUE_SOON_RATIO).toBe(0.375);
  });

  it('computes UTC stages for frequency 8', () => {
    expect(stagesIso(DONE, 8, 'UTC')).toEqual({
      dueSoon: '2027-01-15T00:00:00.000Z',
      due: '2027-01-18T00:00:00.000Z',
      overdue: '2027-01-19T00:00:00.000Z',
    });
  });

  it('makes dueSoon equal due for frequency 1', () => {
    expect(stagesIso(DONE, 1, LA)).toEqual({
      dueSoon: '2027-01-11T08:00:00.000Z',
      due: '2027-01-11T08:00:00.000Z',
      overdue: '2027-01-12T08:00:00.000Z',
    });
  });

  it('makes dueSoon equal due for frequency 2', () => {
    expect(stagesIso(DONE, 2, LA)).toEqual({
      dueSoon: '2027-01-12T08:00:00.000Z',
      due: '2027-01-12T08:00:00.000Z',
      overdue: '2027-01-13T08:00:00.000Z',
    });
  });

  it('computes frequency 3 in Los Angeles', () => {
    expect(stagesIso(DONE, 3, LA)).toEqual({
      dueSoon: '2027-01-12T08:00:00.000Z',
      due: '2027-01-13T08:00:00.000Z',
      overdue: '2027-01-14T08:00:00.000Z',
    });
  });

  it('computes frequency 7 in Los Angeles', () => {
    expect(stagesIso(DONE, 7, LA)).toEqual({
      dueSoon: '2027-01-15T08:00:00.000Z',
      due: '2027-01-17T08:00:00.000Z',
      overdue: '2027-01-18T08:00:00.000Z',
    });
  });

  it('computes frequency 30 in Los Angeles', () => {
    expect(stagesIso(DONE, 30, LA)).toEqual({
      dueSoon: '2027-01-29T08:00:00.000Z',
      due: '2027-02-09T08:00:00.000Z',
      overdue: '2027-02-10T08:00:00.000Z',
    });
  });

  it('uses the local date, not the UTC date, of a late-evening completion', () => {
    // 2027-01-11T03:30Z is January 10, 19:30 in Los Angeles.
    expect(stagesIso('2027-01-11T03:30:00Z', 1, LA)).toEqual({
      dueSoon: '2027-01-11T08:00:00.000Z',
      due: '2027-01-11T08:00:00.000Z',
      overdue: '2027-01-12T08:00:00.000Z',
    });
  });

  it('is local midnight with the right offset across the 23-hour day in New York', () => {
    expect(stagesIso('2027-03-12T15:00:00Z', 2, 'America/New_York')).toEqual({
      dueSoon: '2027-03-14T05:00:00.000Z',
      due: '2027-03-14T05:00:00.000Z',
      overdue: '2027-03-15T04:00:00.000Z',
    });
  });

  it('is local midnight with the right offset across the 25-hour day in New York', () => {
    expect(stagesIso('2027-11-05T15:00:00Z', 2, 'America/New_York')).toEqual({
      dueSoon: '2027-11-07T04:00:00.000Z',
      due: '2027-11-07T04:00:00.000Z',
      overdue: '2027-11-08T05:00:00.000Z',
    });
  });

  it('gives the first instant of a date whose midnight is skipped (Santiago)', () => {
    const s = stagesIso('2027-09-03T15:00:00Z', 2, 'America/Santiago');
    expect(s?.dueSoon).toBe('2027-09-05T04:00:00.000Z');
    expect(s?.due).toBe('2027-09-05T04:00:00.000Z');
    expect(s?.overdue).toBe('2027-09-06T03:00:00.000Z');
  });

  it('gives the earlier of two midnights (Havana)', () => {
    const s = stagesIso('2027-11-05T15:00:00Z', 2, 'America/Havana');
    expect(s?.dueSoon).toBe('2027-11-07T04:00:00.000Z');
    expect(s?.due).toBe('2027-11-07T04:00:00.000Z');
    expect(s?.overdue).toBe('2027-11-08T05:00:00.000Z');
  });

  it('handles a completion stored as household midnight', () => {
    const stored = fromZonedTime('2027-01-10T00:00', LA).toISOString();
    expect(stagesIso(stored, 3, LA)).toEqual({
      dueSoon: '2027-01-12T08:00:00.000Z',
      due: '2027-01-13T08:00:00.000Z',
      overdue: '2027-01-14T08:00:00.000Z',
    });
  });

  it('accepts a Date completion', () => {
    expect(stagesIso(new Date(DONE), 8, 'UTC')?.due).toBe('2027-01-18T00:00:00.000Z');
  });

  it.each([0, -3, NaN, Infinity, undefined, null, '7'])('returns null for frequency %s', (f) => {
    expect(
      computeChoreStages({ dateLastCompleted: DONE, frequency: f as unknown as number }, 'UTC'),
    ).toBeNull();
  });

  it('returns null for an unparseable date', () => {
    expect(stagesIso('not a date', 8, 'UTC')).toBeNull();
  });

  it.each(['', 'Not/AZone'])('returns null for time zone %j', (tz) => {
    expect(stagesIso(DONE, 8, tz)).toBeNull();
  });

  it('reads a date-only string as UTC midnight, as the client does', () => {
    expect(stagesIso('2027-01-10', 8, LA)).toEqual({
      dueSoon: '2027-01-14T08:00:00.000Z',
      due: '2027-01-17T08:00:00.000Z',
      overdue: '2027-01-18T08:00:00.000Z',
    });
  });

  it('handles a large in-range frequency', () => {
    expect(stagesIso(DONE, 100000, 'UTC')).toEqual({
      dueSoon: '2198-02-22T00:00:00.000Z',
      due: '2300-10-26T00:00:00.000Z',
      overdue: '2300-10-27T00:00:00.000Z',
    });
  });

  it.each([1e9, 1e15, 1e300])('returns null for the huge frequency %s', (f) => {
    expect(stagesIso(DONE, f, 'UTC')).toBeNull();
  });

  it('returns null when a target year passes 9999', () => {
    expect(stagesIso(DONE, 3000000, 'UTC')).toBeNull();
  });

  it.each(['0026-07-01', '-002000-07-01T00:00:00Z'])(
    'returns null for the completion %s below year 1000',
    (d) => {
      expect(stagesIso(d, 8, 'UTC')).toBeNull();
    },
  );

  it.each([
    ['an invalid Date', new Date(NaN)],
    ['null', null],
    ['undefined', undefined],
    ['a year above 9999', '+010000-01-01T00:00:00Z'],
  ])('returns null for a completion of %s', (_label, completed) => {
    expect(
      computeChoreStages({ dateLastCompleted: completed as unknown as string, frequency: 8 }, 'UTC'),
    ).toBeNull();
  });

  it('returns null for an undefined time zone', () => {
    expect(
      computeChoreStages({ dateLastCompleted: DONE, frequency: 8 }, undefined as unknown as string),
    ).toBeNull();
  });

  it('accepts a completion in year 1000', () => {
    expect(stagesIso('1000-01-01T12:00:00Z', 8, 'UTC')).toEqual({
      dueSoon: '1000-01-06T00:00:00.000Z',
      due: '1000-01-09T00:00:00.000Z',
      overdue: '1000-01-10T00:00:00.000Z',
    });
  });

  it('accepts a completion in year 9999', () => {
    expect(stagesIso('9999-12-01T12:00:00Z', 8, 'UTC')).toEqual({
      dueSoon: '9999-12-06T00:00:00.000Z',
      due: '9999-12-09T00:00:00.000Z',
      overdue: '9999-12-10T00:00:00.000Z',
    });
  });

  it('handles frequency 0.5', () => {
    expect(stagesIso(DONE, 0.5, 'UTC')).toEqual({
      dueSoon: '2027-01-11T00:00:00.000Z',
      due: null,
      overdue: '2027-01-11T00:00:00.000Z',
    });
  });

  it('handles frequency 1.5', () => {
    expect(stagesIso(DONE, 1.5, 'UTC')).toEqual({
      dueSoon: '2027-01-11T00:00:00.000Z',
      due: null,
      overdue: '2027-01-12T00:00:00.000Z',
    });
  });

  it('gives a null due and the right stages for a non-integer frequency', () => {
    expect(stagesIso(DONE, 2.5, 'UTC')).toEqual({
      dueSoon: '2027-01-12T00:00:00.000Z',
      due: null,
      overdue: '2027-01-13T00:00:00.000Z',
    });
  });
});
