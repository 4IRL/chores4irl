import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import { parse } from 'yaml';

import { REPO_ROOT } from './ports.mjs';

const workflow = parse(fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/d1-backup.yml'), 'utf8'));

const job = workflow.jobs.backup;
const stepIndex = (name) => job.steps.findIndex((step) => step.name === name);
const stepNamed = (name) => {
  const index = stepIndex(name);
  assert.ok(index >= 0, `missing step ${name}`);
  return job.steps[index];
};
const text = (step) => `${JSON.stringify(step.env ?? {})}\n${step.run ?? ''}`;

const CHECKOUT = 'Checkout';
const SETUP_NODE = 'Set up Node';
const INSTALL = 'Install dependencies';
const EXPORT = 'Export D1 database';
const CHECK = 'Check dump';
const ENCRYPT = 'Encrypt dump';
const GENKEY = 'Generate backup key';
const UPLOAD = 'Upload backup';
const VERIFY = 'Verify upload';
const SMOKE = 'Restore smoke check';
const DELETE_FAILED = 'Delete failed backup object';
const PRUNE = 'Prune old backups';
const NOTIFY = 'Notify on failure';
const FORCED = 'Forced failure (fail-test)';
const FORCED_IF = "github.event_name == 'workflow_dispatch' && inputs.fail_test";
// built from parts so no file spells the retired secret name
const OLD_WEBHOOK = 'D1_BACKUP_' + 'ALERT_WEBHOOK';

const ALL_NAMES = [
  CHECKOUT,
  FORCED,
  SETUP_NODE,
  INSTALL,
  EXPORT,
  CHECK,
  ENCRYPT,
  GENKEY,
  UPLOAD,
  VERIFY,
  SMOKE,
  DELETE_FAILED,
  PRUNE,
];
const R2_STEPS = [UPLOAD, VERIFY, DELETE_FAILED, PRUNE];
const runs = () => job.steps.filter((step) => typeof step.run === 'string');
const anyKey = (node, key) =>
  node !== null &&
  typeof node === 'object' &&
  Object.entries(node).some(([k, v]) => k === key || anyKey(v, key));

describe('d1-backup.yml shape', () => {
  it('has the exact steps in order, smoke between verify and delete failed object', () => {
    assert.deepEqual(
      job.steps.map((step) => step.name),
      ALL_NAMES,
    );
    assert.ok(stepIndex(VERIFY) < stepIndex(SMOKE) && stepIndex(SMOKE) < stepIndex(DELETE_FAILED));
    assert.ok(stepIndex(SMOKE) < stepIndex(PRUNE));
  });

  it('has the name, triggers, permissions, concurrency and job settings', () => {
    assert.equal(workflow.name, 'D1 Backup');
    assert.deepEqual(workflow.on.schedule, [{ cron: '17 10 * * 0' }]);
    assert.deepEqual(Object.keys(workflow.on.workflow_dispatch.inputs), ['keep', 'target', 'fail_test']);
    assert.equal(String(workflow.on.workflow_dispatch.inputs.keep.default), '8');
    const target = workflow.on.workflow_dispatch.inputs.target;
    assert.equal(target.type, 'choice');
    assert.equal(target.default, 'backup');
    assert.deepEqual(target.options, ['backup', 'notifs-apply', 'alert-test']);
    const failTest = workflow.on.workflow_dispatch.inputs.fail_test;
    assert.equal(failTest.type, 'boolean');
    assert.equal(failTest.default, false);
    assert.equal(job.if, "github.event_name == 'schedule' || inputs.target == 'backup'");
    assert.deepEqual(workflow.permissions, { contents: 'read' });
    assert.deepEqual(workflow.concurrency, {
      group:
        "${{ (inputs.target == 'notifs-apply' || inputs.target == 'alert-test') && 'd1-backup-notifs-apply' || 'd1-backup' }}",
      'cancel-in-progress': false,
    });
    assert.equal(job['timeout-minutes'], 20);
    assert.equal(job['runs-on'], 'ubuntu-latest');
    assert.equal(String(workflow.env.WRANGLER_SEND_METRICS), 'false');
    assert.match(String(workflow.env.D1_BACKUP_KEEP), /inputs\.keep/);
    assert.match(String(workflow.env.D1_BACKUP_KEEP), /'8'/);
    assert.equal(workflow.env.D1_BACKUP_BUCKET, 'chores4irl-d1-backups');
  });

  it('runs the export against remote chores4irl non-interactively', () => {
    const run = stepNamed(EXPORT).run;
    assert.ok(run.includes('d1 export chores4irl --remote'));
    assert.match(run, /\s-y\s/);
    assert.ok(run.includes('--output'));
    assert.equal(stepNamed(EXPORT)['working-directory'], 'backend');
  });

  it('pins every action to a commit SHA and never uses continue-on-error', () => {
    for (const step of job.steps) {
      if (step.uses) assert.match(step.uses, /@[0-9a-f]{40}/, `${step.name} is not SHA-pinned`);
    }
    assert.equal(anyKey(workflow, 'continue-on-error'), false);
  });
});

describe('d1-backup.yml shell and hygiene', () => {
  it('uses bash (pipefail) and never overrides shell or pipes into grep -q', () => {
    assert.equal(job.defaults.run.shell, 'bash');
    for (const step of job.steps) {
      assert.equal(step.shell, undefined, `${step.name} sets shell`);
    }
    for (const step of runs()) assert.ok(!step.run.includes('| grep -q'), `${step.name} pipes into grep -q`);
  });

  it('never swallows errors', () => {
    for (const step of runs()) {
      for (const bad of ['|| true', 'set +e', '2>/dev/null', '&>/dev/null']) {
        assert.ok(!step.run.includes(bad), `${step.name} contains ${bad}`);
      }
    }
  });

  it('keeps Prune old backups as the last step', () => {
    assert.equal(stepIndex(PRUNE), job.steps.length - 1);
  });

  it('restricts delete-object and step-level if', () => {
    for (const step of runs()) {
      const has = step.run.includes('delete-object');
      assert.equal(has, step.name === PRUNE || step.name === DELETE_FAILED, `delete-object in ${step.name}`);
    }
    for (const step of job.steps) {
      if (step.name === DELETE_FAILED) assert.equal(step.if, 'failure()');
      else if (step.name === FORCED) assert.equal(step.if, FORCED_IF);
      else assert.equal(step.if, undefined, `${step.name} has an if`);
    }
  });

  it('gives every step an integer timeout summing below the job timeout', () => {
    let sum = 0;
    for (const step of job.steps) {
      assert.ok(Number.isInteger(step['timeout-minutes']), `${step.name} lacks timeout-minutes`);
      sum += step['timeout-minutes'];
    }
    assert.ok(sum < job['timeout-minutes'], `step timeouts ${sum} not below job ${job['timeout-minutes']}`);
  });

  it('logs start and end with exit code and duration in each run step', () => {
    for (const step of runs()) {
      assert.match(step.run, /date -u/, `${step.name} does not log date -u`);
      assert.match(step.run, /duration=/, `${step.name} does not log duration`);
    }
  });
});

describe('d1-backup.yml dump gates and traps', () => {
  it('checks the dump is non-empty and has CREATE TABLE via grep on the file', () => {
    const run = stepNamed(CHECK).run;
    assert.ok(run.includes('test -s'));
    assert.match(run, /grep -q 'CREATE TABLE' "\$RUNNER_TEMP\/backup\.sql"/);
  });

  it('has exactly the trap inventory', () => {
    for (const name of [EXPORT, CHECK, ENCRYPT]) {
      const run = stepNamed(name).run;
      assert.match(run, /trap '[^']*rm -f "\$RUNNER_TEMP\/backup\.sql"[^']*' ERR/, `${name} ERR trap`);
      assert.match(run, /trap '[^']*rm -f "\$RUNNER_TEMP\/backup\.sql"[^']*' TERM/, `${name} TERM trap`);
      assert.doesNotMatch(run, /' EXIT/, `${name} has EXIT trap`);
    }
    const smoke = stepNamed(SMOKE).run;
    assert.ok(smoke.includes(`trap 'rm -rf "$RUNNER_TEMP/smoke-db"' EXIT`));
    assert.ok(smoke.includes(`trap 'exit 143' TERM`));
    for (const step of runs()) {
      if ([EXPORT, CHECK, ENCRYPT, SMOKE].includes(step.name)) continue;
      assert.ok(!step.run.includes('trap'), `${step.name} contains trap`);
    }
    const withExit = runs().filter((step) => /' EXIT/.test(step.run));
    assert.deepEqual(
      withExit.map((step) => step.name),
      [SMOKE],
    );
  });

  it('removes backup.sql explicitly after gpg in the encrypt step', () => {
    const run = stepNamed(ENCRYPT).run;
    const gpgAt = run.indexOf('gpg ');
    const rmAt = run.lastIndexOf('rm -f "$RUNNER_TEMP/backup.sql"');
    assert.ok(gpgAt >= 0);
    assert.ok(rmAt > gpgAt, 'explicit rm must come after gpg');
  });
});

describe('d1-backup.yml upload, verify and key', () => {
  it('uploads the .gpg, never backup.sql', () => {
    const run = stepNamed(UPLOAD).run;
    assert.equal(run.split('aws s3 cp').length - 1, 1);
    const cp = run.split('\n').find((line) => line.includes('aws s3 cp'));
    assert.ok(cp, 'no aws s3 cp');
    assert.ok(cp.includes('"s3://$D1_BACKUP_BUCKET/$D1_BACKUP_KEY"'));
    assert.ok(cp.includes('backup.sql.gpg'));
    assert.ok(!/backup\.sql(?!\.gpg)/.test(cp));
  });

  it('verifies size and md5 with a multipart fallback', () => {
    const run = stepNamed(VERIFY).run;
    for (const needle of ['ContentLength', 'ETag', 'md5sum']) assert.ok(run.includes(needle), needle);
    assert.match(run, /multipart/);
  });

  it('sets both when_required checksum vars in every R2 step', () => {
    for (const name of R2_STEPS) {
      const env = stepNamed(name).env;
      assert.equal(env.AWS_REQUEST_CHECKSUM_CALCULATION, 'when_required', name);
      assert.equal(env.AWS_RESPONSE_CHECKSUM_VALIDATION, 'when_required', name);
    }
  });

  it('generates the key once and exports it after test -n', () => {
    const withKey = runs().filter((step) => step.run.includes('scripts/d1-backup.mjs key'));
    assert.deepEqual(
      withKey.map((step) => step.name),
      [GENKEY],
    );
    const run = withKey[0].run;
    assert.ok(run.includes('KEY=$(node scripts/d1-backup.mjs key)'));
    const testAt = run.indexOf('test -n "$KEY"');
    const appendAt = run.indexOf('>> "$GITHUB_ENV"');
    assert.ok(testAt >= 0 && appendAt > testAt);
    for (const name of R2_STEPS) assert.ok(stepNamed(name).run.includes('D1_BACKUP_KEY'), name);
  });
});

describe('d1-backup.yml failed-backup cleanup', () => {
  it('is placed correctly and deletes exactly the one generated key', () => {
    const step = stepNamed(DELETE_FAILED);
    const run = step.run;
    assert.ok(stepIndex(DELETE_FAILED) > stepIndex(VERIFY));
    assert.ok(stepIndex(DELETE_FAILED) < stepIndex(PRUNE));
    assert.equal(run.split('delete-object').length - 1, 1);
    assert.ok(run.includes('--key "$D1_BACKUP_KEY"'));
    for (const bad of ['list-objects', '--prefix', 'xargs', 'for ', 'while ']) {
      assert.ok(!run.includes(bad), `contains ${bad}`);
    }
    assert.match(run, /-z "\$\{?D1_BACKUP_KEY/);
    assert.match(run, /exit 0/);
    assert.ok(run.includes('d1/chores4irl-'));
  });

  it('references only R2 and account secrets', () => {
    const t = text(stepNamed(DELETE_FAILED));
    for (const bad of ['D1_BACKUP_PASSPHRASE', OLD_WEBHOOK, 'CLOUDFLARE_API_TOKEN']) {
      assert.ok(!t.includes(bad), `references ${bad}`);
    }
  });
});

describe('d1-backup.yml restore smoke check', () => {
  it('restores the retained local .gpg through the CLI with the require flags', () => {
    const step = stepNamed(SMOKE);
    const run = step.run;
    assert.ok(run.includes('node scripts/d1-restore.mjs "$RUNNER_TEMP/backup.sql.gpg"'));
    assert.ok(run.includes('--persist-to "$RUNNER_TEMP/smoke-db"'));
    assert.ok(run.includes('--require-rows users,d1_migrations'));
    assert.ok(run.includes('--require-triggers prevent_owner_account_deletion'));
    assert.ok(!run.includes('awk'), 'no inline awk check');
    assert.equal(step.if, undefined);
    assert.match(run, /d1-restore\.mjs[^\n]*\|\| rc=\$\?/);
    assert.match(run.trimEnd(), /test "\$rc" -eq 0$/);
    const nodeAt = run.indexOf('node scripts/d1-restore.mjs');
    assert.ok(run.indexOf("' EXIT") >= 0 && run.indexOf("' EXIT") < nodeAt, 'EXIT trap before node');
    assert.ok(run.indexOf("' TERM") >= 0 && run.indexOf("' TERM") < nodeAt, 'TERM trap before node');
  });

  it('has only the passphrase secret and no R2 access', () => {
    const step = stepNamed(SMOKE);
    assert.deepEqual(Object.keys(step.env), ['D1_BACKUP_PASSPHRASE']);
    assert.equal(step.env.D1_BACKUP_PASSPHRASE, '${{ secrets.D1_BACKUP_PASSPHRASE }}');
    const t = text(step);
    for (const bad of ['R2_', 'AWS_', 'aws ', 'CLOUDFLARE_']) {
      assert.ok(!t.includes(bad), `smoke references ${bad}`);
    }
  });
});

describe('d1-backup.yml prune', () => {
  it('fails closed and calls the CLI', () => {
    const run = stepNamed(PRUNE).run;
    assert.ok(run.includes(`tr '\\t' '\\n'`));
    assert.ok(run.includes('-z "$LISTING"'));
    assert.ok(run.includes('"None"'));
    assert.ok(run.includes('prune --keep "$D1_BACKUP_KEEP" --protect'));
  });
});

describe('d1-backup.yml passphrase and secrets', () => {
  it('feeds the passphrase to gpg on stdin only', () => {
    const run = stepNamed(ENCRYPT).run;
    const gpgLine = run.split('\n').find((line) => line.includes('gpg '));
    assert.ok(gpgLine.includes('--passphrase-fd 0'));
    assert.ok(!gpgLine.includes('--passphrase '));
    assert.ok(!gpgLine.includes('--passphrase='));
    for (const step of runs()) {
      for (const line of step.run.split('\n')) {
        if (!line.includes('D1_BACKUP_PASSPHRASE')) continue;
        if (/^\s*test -n "\$D1_BACKUP_PASSPHRASE"\s*$/.test(line)) continue; // empty-passphrase guard
        assert.match(line, /^\s*(printf|echo) .*D1_BACKUP_PASSPHRASE.*\|\s*gpg\b/, `${step.name}: ${line}`);
      }
    }
    assert.ok(run.includes('test -n "$D1_BACKUP_PASSPHRASE"'), 'encrypt must reject an empty passphrase');
    assert.match(
      gpgLine,
      /^\s*printf .*D1_BACKUP_PASSPHRASE.*\|\s*gpg /,
      'passphrase must be piped into this gpg line',
    );
  });

  it('allows only the per-step secrets, in env only (never templated into run or with)', () => {
    const R2 = ['R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'CLOUDFLARE_ACCOUNT_ID'];
    const allowed = {
      [EXPORT]: ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID'],
      [ENCRYPT]: ['D1_BACKUP_PASSPHRASE'],
      [SMOKE]: ['D1_BACKUP_PASSPHRASE'],
      [UPLOAD]: R2,
      [VERIFY]: R2,
      [DELETE_FAILED]: R2,
      [PRUNE]: R2,
    };
    for (const step of job.steps) {
      const used = [
        ...new Set([...JSON.stringify(step).matchAll(/secrets\.(\w+)/g)].map((match) => match[1])),
      ].sort();
      assert.deepEqual(used, [...(allowed[step.name] ?? [])].sort(), `secrets in ${step.name}`);
      assert.ok(
        !JSON.stringify(step.run ?? '').includes('${{'),
        `${step.name} templates an expression into run`,
      );
    }
  });

  it('scopes each secret to the steps that need it', () => {
    for (const bag of [workflow.env, job.env ?? {}]) {
      assert.ok(!JSON.stringify(bag).includes('secrets.'), 'top-level or job env references secrets');
    }
    for (const step of job.steps) {
      const t = text(step);
      if (t.includes('D1_BACKUP_PASSPHRASE'))
        assert.ok([ENCRYPT, SMOKE].includes(step.name), `passphrase in ${step.name}`);
      if (t.includes('R2_ACCESS_KEY_ID') || t.includes('R2_SECRET_ACCESS_KEY')) {
        assert.ok(R2_STEPS.includes(step.name), `R2 keys in ${step.name}`);
      }
      assert.ok(!t.includes(OLD_WEBHOOK), `${step.name} references the retired webhook secret`);
      if (t.includes('CLOUDFLARE_API_TOKEN')) assert.equal(step.name, EXPORT);
      if (t.includes('CLOUDFLARE_ACCOUNT_ID'))
        assert.ok([EXPORT, ...R2_STEPS].includes(step.name), `account id in ${step.name}`);
    }
  });
});

describe('d1-backup.yml forced failure (fail-test)', () => {
  it('fails before any secret use, is dispatch-only and touches no backup data', () => {
    const step = stepNamed(FORCED);
    assert.equal(stepIndex(FORCED), 1);
    assert.equal(step.if, FORCED_IF);
    assert.ok(step.if.includes("github.event_name == 'workflow_dispatch'"));
    for (const key of ['env', 'with', 'uses']) assert.equal(step[key], undefined, `${key} in ${FORCED}`);
    assert.ok(!JSON.stringify(step).includes('${{ secrets'));
    for (const bad of ['aws', 'npx', 'wrangler', 'gpg', 'node']) {
      assert.ok(!new RegExp(`\\b${bad}\\b`).test(step.run), `${FORCED} run contains ${bad}`);
    }
    assert.match(step.run, /exit 1\s*$/);
    assert.equal(step['timeout-minutes'], 1);
    job.steps.forEach((other, index) => {
      if (other.env || JSON.stringify(other).includes('secrets.')) {
        assert.ok(index > stepIndex(FORCED), `${other.name} runs before ${FORCED}`);
      }
    });
  });
});

describe('d1-backup.yml backup job has no hub access', () => {
  it('has no permissions override, no id-token and no alert step', () => {
    assert.equal(job.permissions, undefined);
    assert.equal(anyKey(job, 'id-token'), false);
    assert.ok(!job.steps.some((step) => step.name === NOTIFY));
    assert.ok(!JSON.stringify(workflow).includes(OLD_WEBHOOK));
  });
});

describe('d1-backup.yml alert job', () => {
  const alert = workflow.jobs.alert;
  const named = (name) => {
    const step = alert.steps.find((step) => step.name === name);
    assert.ok(step, `missing alert step ${name}`);
    return step;
  };

  it('runs only when backup failed with the exact shape', () => {
    assert.deepEqual([alert.needs].flat(), ['backup']);
    assert.equal(alert.if, "always() && needs.backup.result == 'failure'");
    assert.deepEqual(alert.permissions, { contents: 'read', 'id-token': 'write' });
    assert.equal(alert.environment, undefined);
    assert.equal(alert.defaults.run.shell, 'bash');
    assert.deepEqual(
      alert.steps.map((step) => step.name),
      [CHECKOUT, SETUP_NODE, 'Exchange notifs key', NOTIFY],
    );
  });

  it('keeps Notify on failure last, if always(), with no continue-on-error anywhere', () => {
    const notify = alert.steps[alert.steps.length - 1];
    assert.equal(notify.name, NOTIFY);
    assert.equal(notify.if, 'always()');
    assert.equal(anyKey(workflow, 'continue-on-error'), false);
  });

  it('exchanges without a manifest and passes only the four env keys to the script', () => {
    const exchange = named('Exchange notifs key');
    assert.equal(exchange.id, 'notifs');
    assert.match(exchange.uses, /^4IRL\/4irl-notifs\/\.github\/actions\/notifs-app@[0-9a-f]{40}$/);
    assert.equal(exchange.with.app_id, 'chores4irlbackup');
    assert.equal('manifest' in exchange.with, false);
    assert.equal('apply' in exchange.with, false);
    const notify = named(NOTIFY);
    assert.deepEqual(Object.keys(notify.env).sort(), [
      'NOTIFS_ACCESS_CLIENT_ID',
      'NOTIFS_ACCESS_CLIENT_SECRET',
      'NOTIFS_APP_KEY',
      'NOTIFS_DELIVERY_URL',
    ]);
    assert.equal(notify.env.NOTIFS_APP_KEY, '${{ steps.notifs.outputs.key }}');
    assert.ok(notify.run.includes('node scripts/d1-backup-alert.mjs'));
    assert.ok(!notify.run.includes('--test'));
    assert.match(notify.run, /exit "\$rc"\s*$/);
  });

  it('limits secrets to the two Access secrets, in with or env only', () => {
    for (const step of alert.steps) {
      assert.ok(!JSON.stringify(step.run ?? '').includes('${{'), `${step.name} templates into run`);
      const used = [
        ...new Set([...JSON.stringify(step).matchAll(/secrets\.(\w+)/g)].map((match) => match[1])),
      ].sort();
      const expected =
        step.name === 'Exchange notifs key' || step.name === NOTIFY
          ? ['NOTIFS_DELIVERY_ACCESS_CLIENT_ID', 'NOTIFS_DELIVERY_ACCESS_CLIENT_SECRET']
          : [];
      assert.deepEqual(used, expected, `secrets in ${step.name}`);
    }
  });

  it('pins actions, logs date and duration, and bounds timeouts below the job', () => {
    let sum = 0;
    for (const step of alert.steps) {
      if (step.uses) assert.match(step.uses, /@[0-9a-f]{40}/, `${step.name} is not SHA-pinned`);
      if (step.run) {
        assert.match(step.run, /date -u/);
        assert.match(step.run, /duration=/);
      }
      assert.ok(Number.isInteger(step['timeout-minutes']), `${step.name} lacks timeout-minutes`);
      sum += step['timeout-minutes'];
    }
    assert.ok(
      sum < alert['timeout-minutes'],
      `step timeouts ${sum} not below job ${alert['timeout-minutes']}`,
    );
  });
});

describe('d1-backup.yml alert-test job', () => {
  const alertTest = workflow.jobs['alert-test'];

  it('is dispatch-only, main-only, has no needs and runs no backup step', () => {
    assert.equal(
      alertTest.if,
      "github.event_name == 'workflow_dispatch' && inputs.target == 'alert-test' && github.ref == 'refs/heads/main'",
    );
    assert.deepEqual(alertTest.permissions, { contents: 'read', 'id-token': 'write' });
    assert.equal(alertTest.needs, undefined);
    assert.equal(alertTest.environment, undefined);
    for (const step of alertTest.steps) {
      assert.ok(!ALL_NAMES.includes(step.name) || [CHECKOUT, SETUP_NODE].includes(step.name), step.name);
    }
    const last = alertTest.steps[alertTest.steps.length - 1];
    assert.match(
      last.run.split('\n').find((line) => line.includes('d1-backup-alert.mjs')),
      /--test/,
    );
    assert.equal('manifest' in alertTest.steps.find((step) => step.id === 'notifs').with, false);
  });

  it('bounds step timeouts below the job timeout', () => {
    let sum = 0;
    for (const step of alertTest.steps) {
      assert.ok(Number.isInteger(step['timeout-minutes']), `${step.name} lacks timeout-minutes`);
      sum += step['timeout-minutes'];
      if (step.run) assert.match(step.run, /date -u[\s\S]*duration=/);
    }
    assert.ok(sum < alertTest['timeout-minutes']);
  });
});

describe('d1-backup.yml notifs-apply', () => {
  const apply = workflow.jobs['notifs-apply'];
  const applyStep = () => apply.steps.find((step) => String(step.uses ?? '').includes('4irl-notifs'));

  it('is dispatch-only and main-only; id-token holders are exactly the hub jobs', () => {
    assert.deepEqual(Object.keys(workflow.jobs).sort(), ['alert', 'alert-test', 'backup', 'notifs-apply']);
    const holders = Object.entries(workflow.jobs)
      .filter(([, job]) => anyKey(job, 'id-token'))
      .map(([name]) => name)
      .sort();
    assert.deepEqual(holders, ['alert', 'alert-test', 'notifs-apply']);
    assert.equal(
      apply.if,
      "github.event_name == 'workflow_dispatch' && inputs.target == 'notifs-apply' && github.ref == 'refs/heads/main'",
    );
    assert.deepEqual(apply.permissions, { contents: 'read', 'id-token': 'write' });
    assert.equal(apply.environment, undefined);
    assert.equal(job.permissions, undefined);
    assert.equal(job.environment, undefined);
    assert.ok(Number.isInteger(apply['timeout-minutes']));
    assert.equal(anyKey(job, 'id-token'), false);
  });

  it('pins actions to a sha and passes the exact exchange inputs', () => {
    for (const step of apply.steps) {
      if (step.uses) assert.match(step.uses, /@[0-9a-f]{40}/, `${step.name} is not SHA-pinned`);
    }
    assert.equal(apply.steps[0].with['persist-credentials'], false);
    const step = applyStep();
    assert.match(step.uses, /^4IRL\/4irl-notifs\/\.github\/actions\/notifs-app@[0-9a-f]{40}$/);
    assert.deepEqual(step.with, {
      app_id: 'chores4irlbackup',
      delivery_url: 'https://notifs-delivery.4irl.app',
      access_client_id: '${{ secrets.NOTIFS_DELIVERY_ACCESS_CLIENT_ID }}',
      access_client_secret: '${{ secrets.NOTIFS_DELIVERY_ACCESS_CLIENT_SECRET }}',
      manifest: '.notifs/manifest.json',
      apply: 'true',
    });
  });

  it('bounds every step with an integer timeout below the job timeout', () => {
    assert.deepEqual(
      apply.steps.map((step) => step['timeout-minutes']),
      [1, 3],
    );
    let stepTimeoutSum = 0;
    for (const step of apply.steps) {
      assert.ok(Number.isInteger(step['timeout-minutes']), `${step.name} lacks timeout-minutes`);
      stepTimeoutSum += step['timeout-minutes'];
    }
    assert.ok(Number.isInteger(apply['timeout-minutes']), 'notifs-apply job lacks timeout-minutes');
    assert.ok(
      stepTimeoutSum < apply['timeout-minutes'],
      `step timeouts ${stepTimeoutSum} not below job ${apply['timeout-minutes']}`,
    );
  });

  it('references secrets only in with: or env:', () => {
    for (const step of apply.steps) {
      assert.ok(!JSON.stringify(step.run ?? '').includes('secrets.'), `${step.name} run uses secrets`);
      const used = [...JSON.stringify(step).matchAll(/secrets\.(\w+)/g)].map((match) => match[1]);
      for (const name of used) {
        assert.match(name, /^NOTIFS_DELIVERY_ACCESS_CLIENT_(ID|SECRET)$/);
      }
    }
  });
});
