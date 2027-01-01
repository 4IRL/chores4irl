import { fromZonedTime } from 'date-fns-tz';

// Also compiled under the frontend tsconfig by frontend/src/utils/choreDueParity.test.ts: keep it free of Worker-only types.

/**
 * The instants at which a chore enters each stage, as the app's bars classify it.
 * `due` is null when the frequency is not a whole number (no day has daysSince === frequency).
 */
export type ChoreStages = { dueSoon: Date; due: Date | null; overdue: Date };

/**
 * Must equal the last non-`-Infinity` threshold of the client `STATUS_THRESHOLDS`
 * (`frontend/src/assets/constants.ts`). The parity test enforces it.
 */
export const DUE_SOON_RATIO = 0.375;

const MIN_YEAR = 1000;
const MAX_YEAR = 9999;
const PROBE_MS = 15 * 60 * 1000;
const MAX_PROBES = 16;

type LocalDate = { year: number; month: number; day: number };

function formatterFor(timezone: string): Intl.DateTimeFormat | null {
  if (typeof timezone !== 'string' || timezone === '') return null;
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      numberingSystem: 'latn',
      calendar: 'gregory',
    });
  } catch {
    return null;
  }
}

function localDateOf(instant: Date, fmt: Intl.DateTimeFormat): LocalDate {
  const parts = fmt.formatToParts(instant);
  const pick = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? NaN);
  return { year: pick('year'), month: pick('month'), day: pick('day') };
}

function isoDate(d: LocalDate): string {
  const pad = (n: number, w: number): string => String(n).padStart(w, '0');
  return `${pad(d.year, 4)}-${pad(d.month, 2)}-${pad(d.day, 2)}`;
}

function yearInRange(year: number): boolean {
  // Written so that NaN fails.
  return year >= MIN_YEAR && year <= MAX_YEAR;
}

/** The smallest integer day d >= 0 at which the client would leave green (orange or red). */
function firstDueSoonDay(frequency: number): number | null {
  const isDueSoon = (d: number): boolean => d > frequency || (frequency - d) / frequency <= DUE_SOON_RATIO;
  const guess = Math.max(0, Math.floor(frequency * (1 - DUE_SOON_RATIO)) - 2);
  // A counted loop: past 2^53, `d += 1` would not change `d` and a bound on `d` would never end.
  for (let i = 0; i <= 6; i += 1) {
    const d = guess + i;
    if (isDueSoon(d) && (d === 0 || !isDueSoon(d - 1))) return d;
  }
  return null;
}

/**
 * The first instant of the household-local calendar date `target`, or null.
 * `fromZonedTime('<date>T00:00')` is only a starting point: on a date with no 00:00 (a DST jump at
 * midnight) it returns 23:00 of the previous date, and on a date with two 00:00s it may return the
 * later one (which one depends on the process zone), so the result is walked to the true first instant.
 */
function startOfLocalDate(target: LocalDate, timezone: string, fmt: Intl.DateTimeFormat): Date | null {
  if (!yearInRange(target.year)) return null;
  const want = isoDate(target);
  let at = fromZonedTime(`${want}T00:00`, timezone);
  if (Number.isNaN(at.getTime())) return null;
  const key = (d: Date): string => isoDate(localDateOf(d, fmt));
  for (let i = 0; i < MAX_PROBES && key(at) < want; i += 1) {
    at = new Date(at.getTime() + PROBE_MS);
  }
  for (let i = 0; i < MAX_PROBES && key(at) > want; i += 1) {
    at = new Date(at.getTime() - PROBE_MS);
  }
  if (key(at) !== want) return null;
  for (let i = 0; i < MAX_PROBES; i += 1) {
    const earlier = new Date(at.getTime() - PROBE_MS);
    if (key(earlier) !== want) return at;
    at = earlier;
  }
  return null;
}

function stageInstant(
  base: LocalDate,
  days: number,
  timezone: string,
  fmt: Intl.DateTimeFormat,
): Date | null {
  const shifted = new Date(Date.UTC(base.year, base.month - 1, base.day + days));
  if (Number.isNaN(shifted.getTime())) return null;
  const target: LocalDate = {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
  };
  return startOfLocalDate(target, timezone, fmt);
}

/**
 * Turns a chore and its household time zone into the first instants at which the client bar would
 * show it due soon (orange), due (daysSince === frequency) and overdue (red). The result does not
 * depend on the process time zone.
 *
 * Returns `null` (no stages, never throws) for a chore that is never due (frequency not a finite
 * number, or <= 0), an unparseable completion date, an unknown time zone, or a completion or target
 * year outside 1000..9999. A caller that sees `null` for a positive finite `frequency` must log it
 * as bad data (bad date, bad time zone or year out of range); this module logs nothing.
 */
export function computeChoreStages(
  chore: { dateLastCompleted: string | Date; frequency: number },
  timezone: string,
): ChoreStages | null {
  try {
    const { frequency } = chore;
    if (!Number.isFinite(frequency) || frequency <= 0) return null;
    const completed =
      typeof chore.dateLastCompleted === 'string'
        ? new Date(chore.dateLastCompleted)
        : chore.dateLastCompleted;
    if (!(completed instanceof Date) || Number.isNaN(completed.getTime())) return null;
    if (completed.getUTCFullYear() <= 0) return null;
    const fmt = formatterFor(timezone);
    if (fmt === null) return null;
    const base = localDateOf(completed, fmt);
    if (!yearInRange(base.year)) return null;

    const dueSoonDay = firstDueSoonDay(frequency);
    if (dueSoonDay === null) return null;
    const dueSoon = stageInstant(base, dueSoonDay, timezone, fmt);
    const overdue = stageInstant(base, Math.floor(frequency) + 1, timezone, fmt);
    if (dueSoon === null || overdue === null) return null;
    let due: Date | null = null;
    if (Number.isInteger(frequency)) {
      due = stageInstant(base, frequency, timezone, fmt);
      if (due === null) return null;
    }
    return { dueSoon, due, overdue };
  } catch {
    return null;
  }
}
