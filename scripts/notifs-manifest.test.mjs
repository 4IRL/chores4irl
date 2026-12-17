import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import { parse } from 'yaml';

import { REPO_ROOT } from './ports.mjs';

const APP_ID = 'chores4irlbackup';
const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.notifs/manifest.json'), 'utf8'));
const workflow = parse(fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/d1-backup.yml'), 'utf8'));

// Shape rules for this app's manifest, applied to the real file and to inline fixtures.
const violations = (candidate) => {
  const problems = [];
  if (candidate.app_id !== APP_ID) problems.push('app_id');
  const names = new Set();
  for (const dest of candidate.destinations ?? []) {
    names.add(dest.name);
    if (!String(dest.name).startsWith(`${APP_ID}_`)) problems.push(`prefix:${dest.name}`);
    if (dest.registered === 'runtime') {
      for (const key of ['secrets', 'config', 'enabled']) {
        if (key in dest) problems.push(`runtime-${key}:${dest.name}`);
      }
    }
  }
  for (const route of candidate.routes ?? []) {
    for (const name of route.destinations ?? []) {
      if (!names.has(name)) problems.push(`route:${name}`);
    }
  }
  return problems;
};

describe('.notifs/manifest.json', () => {
  it('belongs to chores4irlbackup with one runtime health destination', () => {
    assert.equal(manifest.app_id, APP_ID);
    assert.equal(manifest.heartbeats, undefined);
    assert.equal(manifest.destinations.length, 1);
    const [dest] = manifest.destinations;
    assert.equal(dest.name, 'chores4irlbackup_ops');
    assert.equal(dest.kind, 'health');
    assert.equal(dest.registered, 'runtime');
    for (const key of ['secrets', 'config', 'enabled']) assert.equal(key in dest, false, key);
    assert.deepEqual(violations(manifest), []);
  });

  it('routes only to declared destinations', () => {
    assert.deepEqual(manifest.routes, [{ channel: 'backup', destinations: ['chores4irlbackup_ops'] }]);
  });

  it('matches the app id the d1-backup notifs-apply job exchanges', () => {
    const step = workflow.jobs['notifs-apply'].steps.find((s) =>
      String(s.uses ?? '').includes('4irl-notifs'),
    );
    assert.equal(step.with.app_id, manifest.app_id);
    assert.equal(step.with.manifest, '.notifs/manifest.json');
  });
});

describe('manifest rules (fixtures)', () => {
  const base = () => ({
    app_id: APP_ID,
    destinations: [{ name: `${APP_ID}_ops`, type: 'discord', kind: 'health', registered: 'runtime' }],
    routes: [{ channel: 'backup', destinations: [`${APP_ID}_ops`] }],
  });

  it('accepts the baseline', () => {
    assert.deepEqual(violations(base()), []);
  });

  it('rejects a destination name without the app prefix', () => {
    const candidate = base();
    candidate.destinations[0].name = 'other_ops';
    candidate.routes[0].destinations = ['other_ops'];
    assert.deepEqual(violations(candidate), ['prefix:other_ops']);
  });

  it('rejects a runtime destination carrying secrets', () => {
    const candidate = base();
    candidate.destinations[0].secrets = { url: 'x' };
    assert.deepEqual(violations(candidate), [`runtime-secrets:${APP_ID}_ops`]);
  });

  it('rejects a runtime destination carrying config or enabled, and a wrong app id', () => {
    const candidate = base();
    candidate.destinations[0].config = {};
    candidate.destinations[0].enabled = true;
    candidate.app_id = 'chores4irl';
    assert.deepEqual(violations(candidate), [
      'app_id',
      `runtime-config:${APP_ID}_ops`,
      `runtime-enabled:${APP_ID}_ops`,
    ]);
  });

  it('rejects a route to an undeclared destination', () => {
    const candidate = base();
    candidate.routes[0].destinations = [`${APP_ID}_missing`];
    assert.deepEqual(violations(candidate), [`route:${APP_ID}_missing`]);
  });
});
