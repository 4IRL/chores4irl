// Sends the D1 backup failure alert through the 4irl-notifs hub.
// Imports only node: builtins (the alert jobs run no `npm ci`).
import { fileURLToPath } from 'node:url';

const APP_ID = 'chores4irlbackup';
const CHANNEL = 'backup';
const REDACTED = '[redacted]';
const REQUIRED_ENV = [
  'NOTIFS_APP_KEY',
  'NOTIFS_ACCESS_CLIENT_ID',
  'NOTIFS_ACCESS_CLIENT_SECRET',
  'NOTIFS_DELIVERY_URL',
  'GITHUB_SERVER_URL',
  'GITHUB_REPOSITORY',
  'GITHUB_RUN_ID',
  'GITHUB_RUN_ATTEMPT',
];

export function buildAlert({ runUrl, runId, runAttempt, test }) {
  return {
    app_id: APP_ID,
    channel: CHANNEL,
    idempotency_key: `d1-backup-${test ? 'test-' : ''}${runId}-${runAttempt}`,
    payload: { run_url: runUrl, test: Boolean(test) },
    display: {
      title: test ? 'D1 backup alert test' : 'D1 backup failed',
      body: test ? `Test alert from ${runUrl}` : `D1 Backup failed: ${runUrl}`,
      url: runUrl,
    },
  };
}

function makeScrub(secrets) {
  const values = secrets.filter((secret) => typeof secret === 'string' && secret.length > 0);
  return (value) => {
    let text = String(value);
    for (const secret of values) text = text.split(secret).join(REDACTED);
    return text;
  };
}

export async function sendAlert({ env, fetchImpl, log, now = () => Date.now(), test = false }) {
  const startedAt = now();
  const scrub = makeScrub([env.NOTIFS_APP_KEY, env.NOTIFS_ACCESS_CLIENT_ID, env.NOTIFS_ACCESS_CLIENT_SECRET]);
  const say = (line) => log(`${new Date(now()).toISOString()} ${scrub(line)}`);
  const finish = (rc) => {
    say(`end: rc=${rc} duration=${Math.round((now() - startedAt) / 1000)}s`);
    return rc;
  };

  say(`start: d1-backup-alert test=${test}`);
  const missing = REQUIRED_ENV.filter((name) => !env[name]);
  if (missing.length > 0) {
    for (const name of missing) say(`missing ${name}`);
    return finish(1);
  }

  const runUrl = `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
  const body = buildAlert({
    runUrl,
    runId: env.GITHUB_RUN_ID,
    runAttempt: env.GITHUB_RUN_ATTEMPT,
    test,
  });

  let response;
  let text;
  try {
    response = await fetchImpl(`${env.NOTIFS_DELIVERY_URL}/v1/messages?wait=8`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.NOTIFS_APP_KEY}`,
        'CF-Access-Client-Id': env.NOTIFS_ACCESS_CLIENT_ID,
        'CF-Access-Client-Secret': env.NOTIFS_ACCESS_CLIENT_SECRET,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(20000),
    });
    text = await response.text();
  } catch (err) {
    say(`request failed: ${err && err.message ? err.message : err}`);
    return finish(1);
  }

  say(`http status=${response.status}`);
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }

  if (response.status !== 202) {
    const error = parsed && parsed.error !== undefined ? parsed.error : 'unparseable body';
    const code = parsed && parsed.code !== undefined ? ` code=${parsed.code}` : '';
    say(`hub refused: error=${error}${code}`);
    return finish(1);
  }

  const message = parsed && parsed.message;
  const deliveries = message && message.deliveries;
  if (!Array.isArray(deliveries)) {
    say('response lacks message.deliveries');
    return finish(1);
  }
  say(`message id=${message.message_id} duplicate=${Boolean(parsed.duplicate)}`);
  for (const delivery of deliveries)
    say(`delivery destination=${delivery.destination} state=${delivery.state}`);
  if (deliveries.length === 0) {
    say('no deliveries');
    return finish(1);
  }
  if (!deliveries.every((delivery) => delivery.state === 'delivered')) {
    say('not every delivery delivered');
    return finish(1);
  }
  return finish(0);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const code = await sendAlert({
    env: process.env,
    fetchImpl: fetch,
    log: (line) => process.stdout.write(`${line}\n`),
    test: process.argv.slice(2).includes('--test'),
  });
  process.exit(code);
}
