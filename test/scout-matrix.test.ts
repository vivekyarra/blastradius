import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { loadConfig } from '../src/config.js';
import { matrixPhase, shouldRetryInfra } from '../src/crew/matrix.js';
import { enqueueDependents, npmWeeklyDownloads, scoutDependents, scoutPhase, writeScoutConfig, type ScoutFetch } from '../src/crew/scout.js';
import { openJobQueue } from '../src/state/job-queue.js';
import { readRunLog, RunLog } from '../src/state/run-log.js';
import { fixtureConfig } from './fixtures/crew.js';

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'blastradius-scout-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = await fixtureConfig(dir);
  const runId = 'pipeline';
  return { dir, config, runId, log: new RunLog(config.paths.runsDir, runId) };
}

test('Scout ranks by monthly downloads and rejects unsuitable npm metadata, while retaining manual entries', async (t) => {
  const { dir, config, runId, log } = await fixture(t);
  const base = { dependencies: { 'fast-xml-parser': '^5.3.0' }, scripts: { test: 'vitest run' },
    repository: { url: 'git+https://github.com/owner/repo.git' } };
  const catalog = [
    ['low', 5], ['range', 100], ['placeholder', 90], ['monorepo', 80],
    ['wronghost', 70], ['best', 60], ['missing', 55], ['second', 50], ['@aws-sdk/xml-builder', 10],
  ].map(([name, downloads]) => ({ name, downloads }));
  const metadata = new Map<string, unknown>([
    ['range', { ...base, dependencies: { 'fast-xml-parser': 'not valid' } }],
    ['placeholder', { ...base, scripts: { test: 'echo "Error: no test specified" && exit 1' } }],
    ['monorepo', { ...base, repository: { ...base.repository, directory: 'packages/js' } }],
    ['wronghost', { ...base, repository: 'https://github.com.example.org/owner/repo' }],
    ['best', base], ['second', { ...base, repository: 'git@github.com:owner/second.git' }],
  ]);
  const fetch: ScoutFetch = async (value, init) => {
    const url = new URL(value);
    assert.equal(new Headers(init.headers).get('User-Agent'), 'blastradius (+https://github.com/vivekyarra/blastradius)');
    if (url.hostname === 'packages.ecosyste.ms') {
      assert.equal(url.pathname, '/api/v1/registries/npmjs.org/packages/fast-xml-parser/dependent_packages');
      assert.equal(url.search, '?per_page=100&page=1&sort=downloads&order=desc');
      return Response.json(catalog);
    }
    assert.equal(url.hostname, 'registry.npmjs.org');
    const valueAt = metadata.get(url.pathname.split('/')[1] ?? '');
    return valueAt === undefined ? new Response(null, { status: 404 }) : Response.json(valueAt);
  };
  const discovered = await scoutDependents({ config, log, limit: 2, fetch });
  assert.deepEqual(discovered, [
    { npmName: 'best', repoUrl: 'https://github.com/owner/repo' },
    { npmName: 'second', repoUrl: 'https://github.com/owner/second' },
  ]);
  const decision = readRunLog(config.paths.runsDir, runId);
  assert.equal(decision.length, catalog.length);
  assert.ok(decision.every(({ agent }) => agent === 'scout'));
  const path = join(dir, 'config.json');
  await writeScoutConfig(path, { ...config, sonar: { ...config.sonar, token: 'must-not-serialize' } },
    [{ npmName: '@aws-sdk/xml-builder', repoUrl: 'https://github.com/not/manual' }, ...discovered]);
  assert.deepEqual((await loadConfig(path)).dependents, [...config.dependents, ...discovered]);
  assert.doesNotMatch(await readFile(path, 'utf8'), /must-not-serialize/);
});

test('Scout can resolve a non-version baseline and paginate; HTTP failures are surfaced', async (t) => {
  const { config, log } = await fixture(t);
  config.target.baselineRef = 'main';
  await assert.rejects(scoutDependents({ config, log, limit: 0 }), /positive integer/);
  await assert.rejects(scoutDependents({ config, log, limit: 1 }), /Cannot determine package version/);
  const pages: string[] = [];
  const fetch: ScoutFetch = async (value) => {
    const url = new URL(value);
    if (url.hostname !== 'packages.ecosyste.ms') return Response.json({ dependencies: null });
    const page = url.searchParams.get('page') ?? '';
    pages.push(page);
    const items = page === '1' ? Array.from({ length: 100 }, () => ({ name: '@aws-sdk/xml-builder' })) : [{ name: 'invalid' }];
    return Response.json(items);
  };
  const versionAt = async (ref: string) => { assert.equal(ref, 'main'); return '5.6.0'; };
  assert.deepEqual(await scoutDependents({ config, log, limit: 1, fetch, versionAt }), []);
  assert.deepEqual(pages, ['1', '2']);
  const unavailable = () => Promise.resolve(new Response(null, { status: 503 }));
  await assert.rejects(scoutDependents({ config, log, limit: 1, fetch: unavailable, versionAt }), /catalog returned HTTP 503/);
  await assert.rejects(scoutDependents({ config, log, limit: 1, versionAt, async fetch(url) {
    return url.includes('dependent_packages') ? Response.json([{ name: 'fixture' }]) : unavailable();
  } }), /npm metadata for fixture returned HTTP 503/);
});

test('Scout saves an optional weekly download count and reuses it after an interruption', async (t) => {
  const { config, runId, log } = await fixture(t);
  const queue = await openJobQueue(config.paths, runId);
  const context = { config, runId, log, queue, outputs: {} };
  const fetch: ScoutFetch = async (url) => {
    assert.match(url, /last-week\/%40aws-sdk%2Fxml-builder$/);
    return Response.json({ downloads: 42 });
  };
  await enqueueDependents(context, (name) => npmWeeklyDownloads(name, fetch));
  assert.equal(queue.pending()[0]?.payload.weeklyDownloads, 42);
  await enqueueDependents(context, () => { assert.fail('durable download count should be reused'); });
  assert.equal(log.history.filter(({ event }) => event === 'downloads.weekly').length, 1);
  assert.equal(await npmWeeklyDownloads('fixture', async () => Response.json({ downloads: -1 })), undefined);
  assert.equal(await npmWeeklyDownloads('fixture', async () => new Response(null, { status: 404 })), undefined);
  assert.equal(await npmWeeklyDownloads('fixture', async () => { throw new Error('offline'); }), undefined);
});

test('matrix resume does not rerun completed jobs and renews parallel worker leases', async (t) => {
  const { config, runId, log } = await fixture(t);
  const template = { repoUrl: 'https://github.com/fixture/fixture' };
  config.dependents = ['finished', 'interrupted', 'waiting', 'finished', 'skipped'].map((npmName) =>
    npmName === 'skipped' ? { npmName, ...template, skip: 'fixture skip' } : { npmName, ...template });
  const queue = await openJobQueue(config.paths, runId);
  assert.deepEqual(await scoutPhase({ config, runId, log, queue, outputs: {} }), { enqueued: 3 });
  const done = queue.lease();
  assert.equal(done?.item.idempotencyKey, 'finished');
  assert.ok(done);
  await queue.complete(done, { verdict: 'compatible' });
  assert.equal(queue.lease()?.item.idempotencyKey, 'interrupted');
  const restarted = await openJobQueue(config.paths, runId, { reclaimInterrupted: true, leaseVisibilityMs: 900 });
  assert.deepEqual(await scoutPhase({ config, runId, log, queue: restarted, outputs: {} }), { enqueued: 3 });
  let renewals = 0;
  let active = 0;
  let maxActive = 0;
  let packs = 0;
  const jobs: string[] = [];
  const matrix = matrixPhase(async ({ dependent }) => {
    jobs.push(dependent.npmName);
    maxActive = Math.max(maxActive, ++active);
    await delay(370);
    active--;
    return { npmName: dependent.npmName, commit: 'fixture', verdict: 'compatible', baseline: [], candidate: [] };
  }, () => ({ async run() { assert.fail('unexpected real sandbox'); }, async removeVolume() { assert.fail('unexpected removal'); } }), () => ({ async packAt(ref) {
    packs++;
    return { ref, sha: ref, tarball: `${ref}.tgz`, builtBundle: false };
  } }));
  const context = { config, runId, log, queue: { ...restarted, renew(lease: typeof done) {
    renewals++;
    restarted.renew(lease);
  } }, outputs: {} };
  assert.deepEqual(await matrix(context), { done: 3, dead: 0, failed: 0, queued: 0, leased: 0 });
  assert.deepEqual(jobs.sort(), ['interrupted', 'waiting']);
  assert.equal(maxActive, 2);
  assert.ok(renewals >= 2);
  assert.equal((await readdir(join(config.paths.runsDir, runId, 'results'))).length, 3);
  const reopened = await openJobQueue(config.paths, runId);
  await matrix({ ...context, queue: reopened });
  reopened.enqueueOnce('new', { npmName: 'new', ...template });
  config.target.candidateRef = 'changed-ref';
  await matrix({ ...context, queue: reopened });
  assert.equal(jobs.at(-1), 'new');
  assert.equal(packs, 2);
});
test('matrix retries an infra-error exactly once before keeping it as the verdict', () => {
  assert.equal(shouldRetryInfra({ verdict: 'infra-error' }, 0), true);
  assert.equal(shouldRetryInfra({ verdict: 'infra-error' }, 1), false);
  assert.equal(shouldRetryInfra({ verdict: 'newly-broken' }, 0), false);
  assert.equal(shouldRetryInfra(null, 0), false);
  assert.equal(shouldRetryInfra(['infra-error'], 0), false);
});

test('matrix requeues a first infra-error and keeps the second as the verdict', async (t) => {
  const { config, runId, log } = await fixture(t);
  config.dependents = [{ npmName: 'locked', repoUrl: 'https://github.com/fixture/fixture' }];
  const queue = await openJobQueue(config.paths, runId);
  await scoutPhase({ config, runId, log, queue, outputs: {} });
  let calls = 0;
  const matrix = matrixPhase(async ({ dependent }) => {
    calls++;
    return { npmName: dependent.npmName, commit: null, verdict: 'infra-error', baseline: [], candidate: [], error: 'EBUSY' };
  }, () => ({ async run() { assert.fail('unexpected real sandbox'); }, async removeVolume() { assert.fail('unexpected removal'); } }),
  () => ({ async packAt(ref) { return { ref, sha: ref, tarball: `${ref}.tgz`, builtBundle: false }; } }));
  const counts = await matrix({ config, runId, log, queue, outputs: {} });
  assert.equal(calls, 2);
  assert.deepEqual(counts, { done: 1, dead: 0, failed: 0, queued: 0, leased: 0 });
  assert.equal(log.history.filter(({ event }) => event === 'job.retried').length, 1);
});
