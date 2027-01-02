import { afterEach, describe, expect, it, vi } from 'vitest';
import { STATUS_THRESHOLDS } from '@assets/constants';
import { computeChoreStages, DUE_SOON_RATIO } from '../../../backend/src/chore-due';
import { classifyStatus } from './choreBarMath';
import { daysSinceInZone } from './choreSort';

// Parity between the server's stage instants (backend/src/chore-due.ts) and the client bar
// (daysSinceInZone + classifyStatus). Every failure is reported as a short string, never an object.

type Case = { zone: string; done: Date; f: number };
type Outcome = { failures: string[]; server: string[] };

const DAY_MS = 86_400_000;

const SWEEP_ZONES = [
  'UTC',
  'America/Los_Angeles',
  'America/New_York',
  'Europe/London',
  'Australia/Lord_Howe',
  'Pacific/Kiritimati',
  'America/Santiago',
  'America/Havana',
];
const MIDNIGHT_DST_ZONES = ['America/Santiago', 'America/Havana'];
const SWEEP_FREQUENCIES = [...Array.from({ length: 30 }, (_, i) => i + 1), 2.5, 0.5, 7.5, 45, 100, 365, 1000];

function caseKey(c: Case): string {
  return `${c.zone}|${c.done.toISOString()}|${c.f}`;
}

function iso(d: Date | null): string {
  return d === null ? 'null' : d.toISOString();
}

// Completion instants spread over 2027 (both DST changes of the northern and southern zones) at
// varying times of day. Deterministic: a fixed step, no randomness.
function sweepCompletions(): Date[] {
  const start = Date.UTC(2027, 0, 1, 0, 0, 0);
  const step = 17 * DAY_MS + 7 * 3_600_000 + 13 * 60_000;
  const out: Date[] = [];
  for (let k = 0; k < 22; k += 1) out.push(new Date(start + k * step));
  // Extra times of day around the year's start and the late-March/early-November DST dates.
  for (const day of ['2027-03-13', '2027-03-14', '2027-10-31', '2027-11-06', '2027-11-07']) {
    for (const time of ['00:00:00', '03:30:00', '12:00:00', '23:59:59']) {
      out.push(new Date(`${day}T${time}Z`));
    }
  }
  return out;
}

// The full sweep (8 zones x 37 frequencies x 42 completions, ~2 s idle) runs once, under UTC, split per
// household zone. Each process zone only needs to show the client is unaffected by it, so it runs this subset
// (integer and fractional, f<=2, the 8/5-day threshold, long periods): a sweep per zone under memory
// load is what pushed the test past the 5 s default.
const REDUCED_FREQUENCIES = [1, 2, 3, 7, 8, 14, 30, 2.5, 0.5, 100];

function sweepCases(zones: string[], frequencies: number[] = SWEEP_FREQUENCIES): Case[] {
  const out: Case[] = [];
  const completions = sweepCompletions();
  for (const zone of zones) {
    for (const f of frequencies) {
      for (const done of completions) out.push({ zone, done, f });
    }
  }
  return out;
}

// Completions chosen so that each stage instant lands on a given household-local date.
function dstDateCases(zone: string, date: string, frequencies: number[]): Case[] {
  const out: Case[] = [];
  const target = Date.parse(`${date}T12:00:00Z`);
  for (const f of frequencies) {
    const offsets = new Set([Math.ceil((1 - DUE_SOON_RATIO) * f), f, f + 1]);
    for (const offset of offsets) {
      out.push({ zone, done: new Date(target - offset * DAY_MS), f });
      out.push({ zone, done: new Date(target - offset * DAY_MS + 9 * 3_600_000), f });
    }
  }
  return out;
}

function namedCases(): Case[] {
  return [
    ...dstDateCases('America/New_York', '2027-03-14', [1, 2, 7, 10]),
    ...dstDateCases('America/New_York', '2027-11-07', [1, 2, 7, 10]),
    ...dstDateCases('America/Santiago', '2027-09-05', [1, 2, 7, 10]),
    ...dstDateCases('America/Santiago', '2027-04-03', [1, 2, 7, 10]),
    ...dstDateCases('America/Havana', '2027-11-07', [1, 2, 7, 10]),
    ...dstDateCases('Australia/Lord_Howe', '2027-04-04', [1, 2, 7, 10]),
    ...dstDateCases('Australia/Lord_Howe', '2027-10-03', [1, 2, 7, 10]),
    { zone: 'UTC', done: new Date('2027-01-01T00:00:00Z'), f: 8 },
    { zone: 'UTC', done: new Date('2027-01-01T00:00:00Z'), f: 1 },
    { zone: 'UTC', done: new Date('2027-01-01T00:00:00Z'), f: 2 },
  ];
}

function checkCase(c: Case): Outcome {
  const { zone, done, f } = c;
  const failures: string[] = [];
  const label = (stage: string): string => `${zone} ${done.toISOString()} f=${f} ${stage}`;
  const stages = computeChoreStages({ dateLastCompleted: done.toISOString(), frequency: f }, zone);
  if (stages === null) {
    return { failures: [label('stages null')], server: [`${caseKey(c)} null`] };
  }
  const cls = (x: Date): string => classifyStatus(daysSinceInZone(x, done, zone), f);
  const before = (t: Date): Date => new Date(t.getTime() - 1);

  const { dueSoon, due, overdue } = stages;
  if (!(cls(before(dueSoon)) === 'green' && cls(dueSoon) !== 'green')) failures.push(label('dueSoon'));
  if (!(cls(before(overdue)) !== 'red' && cls(overdue) === 'red')) failures.push(label('overdue'));
  if (Number.isInteger(f)) {
    if (due === null) {
      failures.push(label('due null'));
    } else if (!(
      daysSinceInZone(before(due), done, zone) === f - 1 &&
      daysSinceInZone(due, done, zone) === f &&
      cls(due) === 'orange'
    )) {
      failures.push(label('due'));
    }
    if (f <= 2 && due !== null && due.getTime() !== dueSoon.getTime()) failures.push(label('dueSoon!=due'));
  } else if (due !== null) {
    failures.push(label('due not null'));
  }
  return {
    failures,
    server: [`${caseKey(c)} ${iso(dueSoon)} ${iso(due)} ${iso(overdue)}`],
  };
}

function runCases(cases: Case[]): Outcome {
  const failures: string[] = [];
  const server: string[] = [];
  for (const c of cases) {
    const r = checkCase(c);
    failures.push(...r.failures);
    server.push(...r.server);
  }
  return { failures, server };
}

const EXPECTED_OFFSET: Record<string, number> = {
  UTC: 0,
  'America/Los_Angeles': 420,
  'America/Santiago': 240,
  'Australia/Lord_Howe': -630,
};

function setProcessZone(zone: string): void {
  vi.stubEnv('TZ', zone);
  expect(new Date('2027-07-01T12:00:00Z').getTimezoneOffset()).toBe(EXPECTED_OFFSET[zone]);
}

// The full frequency sweep runs per household zone in its own tests below.
function reducedCases(): Case[] {
  return [...namedCases(), ...sweepCases(SWEEP_ZONES, REDUCED_FREQUENCIES)];
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('server/client threshold parity', () => {
  it('DUE_SOON_RATIO equals the green threshold of STATUS_THRESHOLDS', () => {
    const green = STATUS_THRESHOLDS.find((s) => s.status === 'green');
    expect(green?.threshold).toBe(DUE_SOON_RATIO);
  });

  it('the exact threshold: frequency 8 is orange at 5 days since and green at 4', () => {
    expect(classifyStatus(5, 8)).toBe('orange');
    expect(classifyStatus(4, 8)).toBe('green');
  });

  it('frequency 0 has no stages and is always green', () => {
    const done = new Date('2027-01-01T10:00:00Z');
    expect(computeChoreStages({ dateLastCompleted: done.toISOString(), frequency: 0 }, 'UTC')).toBeNull();
    const bad: string[] = [];
    for (const days of [1, 10, 1000]) {
      const now = new Date(done.getTime() + days * DAY_MS);
      if (classifyStatus(daysSinceInZone(now, done, 'UTC'), 0) !== 'green') bad.push(`f=0 +${days}d`);
    }
    expect(bad).toEqual([]);
  });
});

// The full sweep, one test per household zone so each stays small (~0.3 s idle) instead of one 2 s test.
describe.each(SWEEP_ZONES)('full sweep under process zone UTC, household zone %s', (zone) => {
  it('client and server agree on both sides of every stage instant', () => {
    setProcessZone('UTC');
    const { failures } = runCases(sweepCases([zone]));
    expect(failures.slice(0, 20)).toEqual([]);
  });
});

describe.each(['UTC', 'America/Los_Angeles', 'America/Santiago'])('parity under process zone %s', (pz) => {
  it('client and server agree on both sides of every stage instant', () => {
    setProcessZone(pz);
    const { failures } = runCases(reducedCases());
    expect(failures.slice(0, 20)).toEqual([]);
  });
});

describe('server instants do not depend on the process zone', () => {
  it('are identical under UTC, America/Los_Angeles and America/Santiago', () => {
    const baseline = new Map<string, string>();
    const mismatches: string[] = [];
    const cases = [...namedCases(), ...sweepCases(MIDNIGHT_DST_ZONES, REDUCED_FREQUENCIES)];
    for (const pz of ['UTC', 'America/Los_Angeles', 'America/Santiago']) {
      setProcessZone(pz);
      for (const c of cases) {
        const line = checkCase(c).server[0];
        const prior = baseline.get(caseKey(c));
        if (prior === undefined) baseline.set(caseKey(c), line);
        else if (prior !== line) mismatches.push(`${pz} ${caseKey(c)}`);
      }
      vi.unstubAllEnvs();
    }
    expect(mismatches.slice(0, 20)).toEqual([]);
  });

  it('America/Havana 2027-11-07 is the same under process zone Australia/Lord_Howe', () => {
    const cases = dstDateCases('America/Havana', '2027-11-07', [1, 2, 7, 10]);
    setProcessZone('UTC');
    const utc = cases.map((c) => checkCase(c).server[0]);
    vi.unstubAllEnvs();
    setProcessZone('Australia/Lord_Howe');
    const lordHowe = cases.map((c) => checkCase(c).server[0]);
    expect(lordHowe).toEqual(utc);
  });
});
