import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildAlert, sendAlert } from './d1-backup-alert.mjs';

const SCRIPT = fileURLToPath(new URL('./d1-backup-alert.mjs', import.meta.url));
const KEY = 'SENTINEL-APP-KEY-aaa';
const CID = 'SENTINEL-ACCESS-ID-bbb';
const CSEC = 'SENTINEL-ACCESS-SECRET-ccc';
const RUN_URL = 'https://github.example/4IRL/chores4irl/actions/runs/42';

const ENV = {
  NOTIFS_APP_KEY: KEY,
  NOTIFS_ACCESS_CLIENT_ID: CID,
  NOTIFS_ACCESS_CLIENT_SECRET: CSEC,
  NOTIFS_DELIVERY_URL: 'https://hub.example',
  GITHUB_SERVER_URL: 'https://github.example',
  GITHUB_REPOSITORY: '4IRL/chores4irl',
  GITHUB_RUN_ID: '42',
  GITHUB_RUN_ATTEMPT: '2',
};

function reply(status, body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return { status, text: async () => text };
}

function ok(states, duplicate = false) {
  return reply(202, {
    duplicate,
    message: {
      message_id: 'msg-1',
      deliveries: states.map((state, i) => ({ destination: `chores4irlbackup_ops${i}`, state })),
    },
  });
}

async function run({ env = ENV, response, error, testMode = false } = {}) {
  const calls = [];
  const lines = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (error) throw error;
    return response;
  };
  const rc = await sendAlert({ env, fetchImpl, log: (line) => lines.push(line), test: testMode });
  return { rc, calls, out: lines.join('\n') };
}

function assertNoSecrets(out) {
  assert.equal(out.includes(KEY), false);
  assert.equal(out.includes(CID), false);
  assert.equal(out.includes(CSEC), false);
}

test('success: exact url, headers and body, exit 0', async () => {
  const { rc, calls, out } = await run({ response: ok(['delivered']) });
  assert.equal(rc, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://hub.example/v1/messages?wait=8');
  const { init } = calls[0];
  assert.equal(init.method, 'POST');
  assert.equal(init.headers.Authorization, `Bearer ${KEY}`);
  assert.equal(init.headers['CF-Access-Client-Id'], CID);
  assert.equal(init.headers['CF-Access-Client-Secret'], CSEC);
  assert.equal(init.headers['Content-Type'], 'application/json');
  assert.equal(init.redirect, 'error');
  assert.equal(
    init.body,
    JSON.stringify(buildAlert({ runUrl: RUN_URL, runId: '42', runAttempt: '2', test: false })),
  );
  const body = JSON.parse(init.body);
  assert.equal(body.idempotency_key, 'd1-backup-42-2');
  assert.equal(body.display.title, 'D1 backup failed');
  assert.equal(body.display.body, `D1 Backup failed: ${RUN_URL}`);
  assert.equal('to' in body, false);
  assert.ok(out.includes('rc=0'));
  assertNoSecrets(out);
});

test('--test builds the test key and display', async () => {
  const { rc, calls } = await run({ response: ok(['delivered']), testMode: true });
  assert.equal(rc, 0);
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.idempotency_key, 'd1-backup-test-42-2');
  assert.equal(body.display.title, 'D1 backup alert test');
  assert.equal(body.display.body, `Test alert from ${RUN_URL}`);
  assert.equal(body.payload.test, true);
});

test('duplicate all delivered exits 0', async () => {
  assert.equal((await run({ response: ok(['delivered'], true) })).rc, 0);
});

test('duplicate with pending or dead delivery exits 1', async () => {
  assert.equal((await run({ response: ok(['delivered', 'pending'], true) })).rc, 1);
  assert.equal((await run({ response: ok(['dead'], true) })).rc, 1);
});

test('pending, dead and empty deliveries exit 1', async () => {
  assert.equal((await run({ response: ok(['pending']) })).rc, 1);
  assert.equal((await run({ response: ok(['dead']) })).rc, 1);
  assert.equal((await run({ response: ok([]) })).rc, 1);
});

test('redirect, network error and timeout exit 1', async () => {
  const errs = [
    new TypeError('fetch failed: redirect mode is set to error'),
    new Error('connect ECONNREFUSED'),
    new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
  ];
  for (const error of errs) {
    const { rc, out } = await run({ error });
    assert.equal(rc, 1);
    assertNoSecrets(out);
  }
});

test('401, 409 and 503 exit 1 with status logged', async () => {
  for (const [status, body] of [
    [401, { error: 'unauthorized' }],
    [409, { error: 'conflict', code: 'app_already_bound' }],
    [503, { error: 'unavailable' }],
  ]) {
    const { rc, out } = await run({ response: reply(status, body) });
    assert.equal(rc, 1);
    assert.ok(out.includes(`status=${status}`));
  }
  const { out } = await run({ response: reply(409, { error: 'x', code: 'app_already_bound' }) });
  assert.ok(out.includes('code=app_already_bound'));
});

test('missing env exits 1 with no fetch, naming only the variable', async () => {
  const env = { ...ENV };
  delete env.NOTIFS_APP_KEY;
  const { rc, calls, out } = await run({ env, response: ok(['delivered']) });
  assert.equal(rc, 1);
  assert.equal(calls.length, 0);
  assert.ok(out.includes('missing NOTIFS_APP_KEY'));
  assert.equal(out.includes(CID), false);
});

test('2xx with non-JSON or missing deliveries exits 1', async () => {
  assert.equal((await run({ response: reply(202, 'not json') })).rc, 1);
  assert.equal((await run({ response: reply(202, { message: {} }) })).rc, 1);
  assert.equal((await run({ response: reply(202, {}) })).rc, 1);
});

test('secrets echoed in error body, code or thrown error are scrubbed', async () => {
  const echo = await run({
    response: reply(502, { error: `bad ${KEY} ${CID}`, code: `c-${CSEC}` }),
  });
  assert.equal(echo.rc, 1);
  assert.ok(echo.out.includes('status=502'));
  assert.ok(echo.out.includes('[redacted]'));
  assertNoSecrets(echo.out);

  const thrown = await run({ error: new Error(`boom ${KEY} ${CID} ${CSEC}`) });
  assert.equal(thrown.rc, 1);
  assert.ok(thrown.out.includes('[redacted]'));
  assertNoSecrets(thrown.out);

  const destEcho = await run({
    response: reply(202, {
      message: { message_id: KEY, deliveries: [{ destination: CSEC, state: CID }] },
    }),
  });
  assert.equal(destEcho.rc, 1);
  assertNoSecrets(destEcho.out);
});

test('script imports only node: builtins', () => {
  const src = fs.readFileSync(SCRIPT, 'utf8');
  const specs = [
    ...[...src.matchAll(/^\s*import\s[^'"]*?from\s*['"]([^'"]+)['"]/gm)].map((match) => match[1]),
    ...[...src.matchAll(/^\s*import\s*['"]([^'"]+)['"]/gm)].map((match) => match[1]),
    ...[...src.matchAll(/\b(?:import|require)\(\s*['"]([^'"]+)['"]/g)].map((match) => match[1]),
  ];
  assert.ok(specs.length > 0);
  for (const spec of specs) assert.equal(spec.startsWith('node:'), true, spec);
  assert.equal(/\b(?:import|require)\(\s*[^'"\s]/.test(src), false);
});

test('CLI with empty env exits 1 naming the missing var', () => {
  const result = spawnSync(process.execPath, [SCRIPT], { env: {}, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.ok((result.stdout + result.stderr).includes('missing NOTIFS_APP_KEY'));
});

test('CLI --test flag is wired through to the alert run', () => {
  const result = spawnSync(process.execPath, [SCRIPT, '--test'], { env: {}, encoding: 'utf8' });
  assert.ok((result.stdout + result.stderr).includes('start: d1-backup-alert test=true'));
});
