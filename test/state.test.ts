import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { readJson, writeJsonAtomic } from '../src/state/atomic.js';
import { openJobQueue } from '../src/state/job-queue.js';
import { readRunLog, renderLogText, RunLog } from '../src/state/run-log.js';

async function tempDir(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'blastradius-state-'));
  t.after(() => rm(dir, { recursive: true }));
  return dir;
}

test('atomically creates and replaces JSON, without leaving a temp file', async (t) => {
  const dir = await tempDir(t);
  const path = join(dir, 'nested', 'value.json');
  assert.equal(await readJson(path), undefined);
  await writeJsonAtomic(path, { ready: false });
  assert.deepEqual(await readJson(path), { ready: false });
  await writeJsonAtomic(path, { ready: true });
  assert.deepEqual(await readJson(path), { ready: true });
  await assert.rejects(writeJsonAtomic(path, undefined), TypeError);
  await assert.rejects(writeJsonAtomic(join(dir, 'nested'), 1));
  assert.deepEqual(await readdir(dir), ['nested']);
  assert.deepEqual(await readdir(join(dir, 'nested')), ['value.json']);
  await writeFile(path, '{malformed');
  await assert.rejects(readJson(path), SyntaxError);
});

test('run log resumes numbering after a torn line and renders one line per event', async (t) => {
  const dir = await tempDir(t);
  assert.deepEqual(readRunLog(dir, 'demo'), []);
  const first = new RunLog(dir, 'demo').append({ agent: 'scout', phase: 'scout', event: 'started' });
  assert.equal(first.seq, 1);
  assert.equal(first.runId, 'demo');
  assert.equal(first.ts, new Date(first.ts).toISOString());
  const path = join(dir, 'demo', 'log.jsonl');
  await appendFile(path, '{"seq":2,"broken":"雪');
  assert.deepEqual(readRunLog(dir, 'demo'), [first]);
  const second = new RunLog(dir, 'demo').append({
    agent: 'runner', phase: 'matrix', event: 'finished', item: '@scope/pkg', detail: { ok: true },
  });
  const third = new RunLog(dir, 'demo').append({ agent: 'herald', phase: 'report', event: 'finished', detail: 'line\r\nbreak' });
  assert.deepEqual([second.seq, third.seq], [2, 3]);
  const entries = readRunLog(dir, 'demo');
  assert.deepEqual(entries, [first, second, third]);
  assert.equal(await readFile(path, 'utf8'), `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`);
  assert.match(renderLogText(entries), /^\d{2}:\d{2}:\d{2}  scout  scout  started\n.*  @scope\/pkg  \{"ok":true\}\n.*  line\\r\\nbreak$/);
  await rm(path);
  await mkdir(path);
  assert.throws(() => readRunLog(dir, 'demo'));
});

test('queue keeps terminal keys and repairs result files from durable acknowledgments', async (t) => {
  const dir = await tempDir(t);
  const paths = { stateDir: join(dir, 'state'), runsDir: join(dir, 'runs') };
  const queue = await openJobQueue(paths, 'demo', { maxRetries: 1 });
  queue.enqueueOnce('@scope/pkg', { original: true });
  queue.enqueueOnce('@scope/pkg', { original: false });
  queue.enqueueOnce('doomed', {});
  const first = queue.lease();
  assert.ok(first);
  assert.deepEqual(first.item.payload, { original: true });
  await queue.complete(first, { ok: true });
  const results = join(paths.runsDir, 'demo', 'results');
  const [file] = await readdir(results);
  assert.match(file ?? '', /^[a-f0-9]{64}\.json$/);
  assert.ok(file);
  assert.deepEqual(await readJson(join(results, file)), { ok: true });
  await rm(join(results, file)); // Simulate a kill after Omega records done but before the result is published.

  const reopened = await openJobQueue(paths, 'demo', { maxRetries: 1 });
  reopened.enqueueOnce('@scope/pkg', {});
  assert.deepEqual(await readJson(join(results, file)), { ok: true });
  const failing = reopened.lease();
  assert.ok(failing);
  assert.equal(failing.item.idempotencyKey, 'doomed');
  assert.equal(reopened.fail(failing, new Error('try again')).state, 'queued');
  const retry = reopened.lease();
  assert.ok(retry);
  assert.equal(reopened.fail(retry, 'permanent failure').state, 'dead');

  const final = await openJobQueue(paths, 'demo');
  final.enqueueOnce('doomed', {});
  assert.equal(final.lease(), undefined);
  assert.deepEqual(final.pending(), []);
  assert.deepEqual(final.counts(), { queued: 0, leased: 0, done: 1, failed: 0, dead: 1 });
});

test('opening a queue expires over-deadline leases but preserves live leases', async (t) => {
  const dir = await tempDir(t);
  const paths = { stateDir: join(dir, 'state'), runsDir: join(dir, 'runs') };
  const leaseVisibilityMs = 100;
  const queue = await openJobQueue(paths, 'demo', { now: () => 0, leaseVisibilityMs });
  queue.enqueueOnce('crashed', {});
  const held = queue.lease();
  assert.ok(held);

  const live = await openJobQueue(paths, 'demo', { now: () => 50, leaseVisibilityMs });
  assert.equal(live.pending()[0]?.state, 'leased');
  assert.equal(live.lease(), undefined);
  const expired = await openJobQueue(paths, 'demo', { now: () => 101, leaseVisibilityMs });
  assert.equal(expired.pending()[0]?.state, 'queued');
  const recovered = expired.lease();
  assert.ok(recovered);
  assert.equal(recovered.item.id, held.item.id);
  assert.notEqual(recovered.leaseId, held.leaseId);
  await assert.rejects(expired.complete(held, null));
  await expired.complete(recovered, null);
});
