import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import { parse } from 'yaml';

import { REPO_ROOT } from './ports.mjs';

const workflow = parse(fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8'));
const backendPackage = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'backend/package.json'), 'utf8'));

const job = workflow.jobs['deploy-backend'];
const stepIndex = (name) => job.steps.findIndex((step) => step.name === name);
const stepNamed = (name) => {
  const index = stepIndex(name);
  assert.ok(index >= 0, `missing step ${name}`);
  return job.steps[index];
};
const norm = (s) => String(s).replace(/\s+/g, '');

// Every 4irl-notifs ref in a workflow's text, read per step from the parsed YAML: the `@<ref>` of a
// `uses: 4IRL/4irl-notifs/...` step and the `with.ref` of a `with.repository: 4IRL/4irl-notifs` checkout
// (a checkout with no `ref` yields '' so it fails the 40-hex check). Case-insensitive, like GitHub.
const notifsRefs = (text) => {
  const refs = [];
  for (const job of Object.values(parse(text).jobs ?? {})) {
    for (const step of job.steps ?? []) {
      const used = String(step.uses ?? '').match(/^4IRL\/4irl-notifs\/[^@]+@(.*)$/i);
      if (used) refs.push(used[1]);
      if (/^4IRL\/4irl-notifs$/i.test(String(step.with?.repository ?? '')))
        refs.push(String(step.with.ref ?? ''));
    }
  }
  return refs;
};

// One pin: at least one ref, every ref a 40-hex sha, all identical.
const assertOnePin = (refs, label) => {
  assert.ok(refs.length >= 1, `${label}: no 4irl-notifs reference`);
  for (const sha of refs) assert.match(sha, /^[0-9a-f]{40}$/, `${label}: ref '${sha}' is not a 40-hex sha`);
  assert.equal(new Set(refs).size, 1, `${label}: 4irl-notifs refs differ: ${[...new Set(refs)].join(', ')}`);
};

const RESTORE = 'Record D1 restore point';
const APPLY = 'Apply D1 migrations';
const DEPLOY = 'Deploy Worker';
const CF_ENV = {
  CLOUDFLARE_API_TOKEN: '${{ secrets.CLOUDFLARE_API_TOKEN }}',
  CLOUDFLARE_ACCOUNT_ID: '${{ secrets.CLOUDFLARE_ACCOUNT_ID }}',
};

describe('ci.yml deploy-backend migrations', () => {
  it('orders restore point, apply, deploy', () => {
    const [restore, apply, deploy] = [RESTORE, APPLY, DEPLOY].map(stepIndex);
    assert.ok(restore >= 0 && apply >= 0 && deploy >= 0, 'restore, apply and deploy steps must all exist');
    assert.ok(restore < apply, 'restore point must precede apply');
    assert.ok(apply < deploy, 'apply must precede deploy');
  });

  it('gates the job on a main push and adds no step-level if or continue-on-error', () => {
    // The job-level `if` literal is a deliberate guard: changing it must fail this test.
    assert.equal(job.if, "github.event_name == 'push' && github.ref == 'refs/heads/main'");
    for (const name of [RESTORE, APPLY]) {
      const step = stepNamed(name);
      assert.equal(step['continue-on-error'], undefined, `${name} has continue-on-error`);
      assert.equal(step.if, undefined, `${name} has a step-level if`);
    }
  });

  it('runs the expected commands', () => {
    const restore = stepNamed(RESTORE);
    assert.equal(restore.run, 'npx wrangler d1 time-travel info chores4irl');
    assert.equal(restore['working-directory'], 'backend');
    const apply = stepNamed(APPLY);
    assert.equal(apply.run, 'npm run migrate:remote --workspace backend');
    assert.equal(apply['working-directory'], undefined);
  });

  it('passes exactly the Cloudflare secrets', () => {
    const normEnv = (env) => Object.fromEntries(Object.entries(env).map(([k, v]) => [k, norm(v)]));
    assert.deepEqual(normEnv(stepNamed(RESTORE).env), normEnv(CF_ENV));
    assert.deepEqual(normEnv(stepNamed(APPLY).env), normEnv(CF_ENV));
  });

  it('targets remote D1', () => {
    assert.match(backendPackage.scripts['migrate:remote'], /d1 migrations apply/);
    assert.match(backendPackage.scripts['migrate:remote'], /--remote/);
    assert.doesNotMatch(backendPackage.scripts['migrate:remote'], /--env|--local/);
  });

  it('folds the notifs key exchange into deploy-backend', () => {
    assert.equal(workflow.jobs['notifs-identity'], undefined);
    assert.deepEqual(job.permissions, { contents: 'read', 'id-token': 'write' });
    assert.equal(job.environment, undefined);

    const notifs = stepNamed('Exchange notifs app key');
    assert.equal(notifs.id, 'notifs');
    assert.match(notifs.uses, /^4IRL\/4irl-notifs\/\.github\/actions\/notifs-app@[0-9a-f]{40}$/);
    assert.equal(notifs['continue-on-error'], undefined);
    assert.equal(notifs.if, undefined);
    assert.ok(stepIndex('Exchange notifs app key') < stepIndex(RESTORE), 'exchange must precede D1 steps');
    assert.deepEqual(Object.keys(notifs.with).sort(), [
      'access_client_id',
      'access_client_secret',
      'app_id',
      'delivery_url',
    ]);
  });

  it('hands the key and Access pair to the Worker as secrets', () => {
    const deploy = stepNamed(DEPLOY);
    const secrets = String(deploy.with.secrets)
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    assert.deepEqual(secrets.sort(), [
      'NOTIFS_APP_KEY',
      'NOTIFS_DELIVERY_ACCESS_CLIENT_ID',
      'NOTIFS_DELIVERY_ACCESS_CLIENT_SECRET',
    ]);
    for (const name of secrets) {
      assert.ok(deploy.env?.[name] !== undefined, `${name} missing from Deploy Worker env`);
    }
    assert.equal(norm(deploy.env.NOTIFS_APP_KEY), norm('${{ steps.notifs.outputs.key }}'));
    for (const name of ['NOTIFS_DELIVERY_ACCESS_CLIENT_ID', 'NOTIFS_DELIVERY_ACCESS_CLIENT_SECRET']) {
      assert.equal(norm(deploy.env[name]), norm(`\${{ secrets.${name} }}`));
    }
  });

  it('keeps the exchange, workflow secret names and local config names consistent', () => {
    assert.ok(
      stepIndex('Exchange notifs app key') < stepIndex(DEPLOY),
      'exchange must precede Deploy Worker',
    );

    const devVarsKeys = fs
      .readFileSync(path.join(REPO_ROOT, 'backend/.dev.vars.example'), 'utf8')
      .split('\n')
      .map((line) => line.match(/^([A-Z0-9_]+)=/)?.[1])
      .filter(Boolean);
    const secrets = String(stepNamed(DEPLOY).with.secrets)
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const name of secrets) {
      assert.ok(devVarsKeys.includes(name), `${name} missing from backend/.dev.vars.example`);
    }

    const wrangler = fs.readFileSync(path.join(REPO_ROOT, 'backend/wrangler.toml'), 'utf8');
    assert.match(wrangler, /^NOTIFS_DELIVERY_BASE_URL\s*=/m);
  });

  it('uses the notifs-app action only in deploy-backend', () => {
    const uses = (job) => (job.steps ?? []).filter((step) => /notifs-app/.test(String(step.uses ?? '')));
    assert.equal(uses(job).length, 1, 'deploy-backend must have exactly one notifs-app use');
    for (const [name, job] of Object.entries(workflow.jobs)) {
      if (name === 'deploy-backend') continue;
      for (const step of job.steps ?? []) {
        assert.doesNotMatch(String(step.uses ?? ''), /notifs-app/, `${name} uses notifs-app`);
      }
    }
  });

  it('pins every 4irl-notifs reference to one identical sha', () => {
    const read = (file) => fs.readFileSync(path.join(REPO_ROOT, '.github/workflows', file), 'utf8');
    const ci = notifsRefs(read('ci.yml'));
    assertOnePin([...ci, ...notifsRefs(read('d1-backup.yml'))], 'ci.yml + d1-backup.yml');
  });

  it('the pin check accepts equal shas and rejects mismatched, unpinned or non-hex refs', () => {
    const sha1 = 'a'.repeat(40);
    const sha2 = 'b'.repeat(40);
    const wf = (steps) => `jobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n${steps}`;
    const action = (sha) => `      - uses: 4IRL/4irl-notifs/.github/actions/notifs-app@${sha}\n`;
    const checkout = (ref) =>
      `      - uses: actions/checkout@x\n        with:\n          repository: 4IRL/4irl-notifs\n${ref}`;
    const mixed = notifsRefs(wf(action(sha1) + checkout(`          ref: ${sha2}\n`)));
    assert.deepEqual(mixed, [sha1, sha2]);
    assert.throws(() => assertOnePin(mixed, 'fixture'), /differ/);
    assert.doesNotThrow(() =>
      assertOnePin(notifsRefs(wf(action(sha1) + checkout(`          ref: ${sha1}\n`))), 'f'),
    );
    assert.throws(() => assertOnePin(notifsRefs(wf(checkout(''))), 'fixture'), /40-hex/);
    assert.throws(() => assertOnePin(notifsRefs(wf(action('main'))), 'fixture'), /40-hex/);
    assert.throws(() => assertOnePin([], 'fixture'), /no 4irl-notifs/);
  });

  it('cancels in-progress runs only for pull requests', () => {
    assert.equal(
      norm(workflow.concurrency['cancel-in-progress']),
      norm("${{ github.event_name == 'pull_request' }}"),
    );
  });
});

describe('ci.yml job graph', () => {
  const DEPLOY_JOBS = ['deploy-backend', 'deploy-frontend', 'deploy-preview'];
  const checkJobs = Object.keys(workflow.jobs).filter((name) => !DEPLOY_JOBS.includes(name));

  it('runs every check job without waiting on another', () => {
    assert.ok(checkJobs.length >= 4, checkJobs.join(', '));
    for (const name of checkJobs) assert.equal(workflow.jobs[name].needs, undefined, `${name} has needs`);
  });

  it('gates both production deploys on every check job', () => {
    for (const name of ['deploy-backend', 'deploy-frontend']) {
      assert.deepEqual([...workflow.jobs[name].needs].sort(), [...checkJobs].sort(), name);
    }
  });

  it('installs production deploy dependencies with a clean npm ci', () => {
    for (const name of ['deploy-backend', 'deploy-frontend']) {
      const { steps } = workflow.jobs[name];
      const install = steps.find((step) => step.name === 'Install dependencies');
      assert.equal(install?.run, 'npm ci', name);
      assert.equal(install.if, undefined, name);
      assert.ok(
        !steps.some((step) => /^actions\/cache/.test(String(step.uses ?? ''))),
        `${name} uses a cache`,
      );
    }
  });
});

describe('ci.yml e2e job image', () => {
  it('pins the Playwright image to the installed @playwright/test version and a digest', () => {
    const rootPackage = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    const version = rootPackage.devDependencies['@playwright/test'];
    const image = String(workflow.jobs['test-e2e'].container?.image);
    const match = image.match(/^mcr\.microsoft\.com\/playwright:v([\d.]+)-[a-z]+@sha256:[0-9a-f]{64}$/);
    assert.ok(match, `unexpected e2e image ${image}`);
    assert.equal(match[1], version, 'bump the e2e image tag and digest together with @playwright/test');
  });
});

describe('ci.yml lint job steps', () => {
  const lintSteps = workflow.jobs.lint.steps;
  const lintIndex = (name) => lintSteps.findIndex((step) => step.name === name);

  it('sets up Go (sha-pinned, 1.26.0) before running make lint-actions', () => {
    const goIndex = lintIndex('Set up Go');
    const actionsIndex = lintIndex('Lint workflows');
    assert.ok(goIndex >= 0, 'lint job has no Set up Go step');
    assert.ok(actionsIndex >= 0, 'lint job has no Lint workflows step');
    assert.ok(goIndex < actionsIndex, `Set up Go (${goIndex}) must precede Lint workflows (${actionsIndex})`);
    assert.match(String(lintSteps[goIndex].uses), /^actions\/setup-go@[0-9a-f]{40}(\s|$)/);
    assert.equal(String(lintSteps[goIndex].with?.['go-version']), '1.26.0');
    assert.equal(lintSteps[actionsIndex].run, 'make lint-actions');
  });

  it('checks out the 4irl-notifs tooling before linting the notifs manifest', () => {
    const checkoutIndex = lintIndex('Check out 4irl-notifs tooling');
    const manifestIndex = lintIndex('Lint notifs manifest');
    assert.ok(checkoutIndex >= 0, 'lint job has no 4irl-notifs tooling checkout step');
    assert.ok(manifestIndex >= 0, 'lint job has no Lint notifs manifest step');
    assert.ok(
      checkoutIndex < manifestIndex,
      `tooling checkout (${checkoutIndex}) must precede Lint notifs manifest (${manifestIndex})`,
    );
    const checkout = lintSteps[checkoutIndex];
    assert.match(String(checkout.uses), /^actions\/checkout@[0-9a-f]{40}(\s|$)/);
    assert.equal(checkout.with?.repository, '4IRL/4irl-notifs');
    assert.equal(checkout.with?.['persist-credentials'], false);
    assert.equal(checkout.with?.path, 'notifs-src');
    const lintRun = String(lintSteps[manifestIndex].run);
    assert.ok(lintRun.includes('--target app'), lintRun);
    assert.ok(lintRun.includes('.notifs/manifest.json'), lintRun);
  });
});

describe('Makefile lint-manifest guard', () => {
  const runLintManifest = (notifsSrc) => {
    const result = spawnSync('make', ['--no-print-directory', 'lint-manifest', `NOTIFS_SRC=${notifsSrc}`], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 30_000,
      env: { ...process.env, MAKEFLAGS: '', MAKELEVEL: '' },
    });
    return { status: result.status, output: `${result.stdout}${result.stderr}` };
  };

  it('exits 2 with a usage message when NOTIFS_SRC is unset', () => {
    const result = runLintManifest('');
    assert.equal(result.status, 2);
    assert.ok(result.output.includes('usage: make lint-manifest NOTIFS_SRC='), result.output);
  });

  it('exits 2 with a usage message when NOTIFS_SRC is not a directory', () => {
    const result = runLintManifest('/nonexistent-notifs-src');
    assert.equal(result.status, 2);
    assert.ok(result.output.includes('usage: make lint-manifest NOTIFS_SRC='), result.output);
    assert.ok(result.output.includes('/nonexistent-notifs-src'), result.output);
  });

  it('lists lint-actions as a prerequisite of the lint target', () => {
    const makefile = fs.readFileSync(path.join(REPO_ROOT, 'Makefile'), 'utf8');
    const lintLine = makefile.split('\n').find((line) => line.startsWith('lint:'));
    assert.ok(lintLine !== undefined, 'Makefile has no lint target');
    const prerequisites = lintLine.slice('lint:'.length).split('##')[0].trim().split(/\s+/);
    assert.ok(prerequisites.includes('lint-actions'), lintLine);
  });
});
