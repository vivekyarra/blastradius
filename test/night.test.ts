import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { nightRuns } from '../src/crew/night-runs.js';
import { nightStatus, runNight } from '../src/crew/night.js';
import { runCrew } from '../src/crew/pipeline.js';
import { readRunLog } from '../src/state/run-log.js';
import { fixtureConfig } from './fixtures/crew.js';

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'blastradius-night-'));
  t.after(() => rm(dir, { recursive: true }));
  const config = await fixtureConfig(dir);
  config.dependents = [];
  return { dir, config };
}

test('night resumes the unfinished comparison and never reruns a finished one', async (t) => {
  const { config } = await fixture(t);
  config.sonar.token = 'must-not-save-token';
  config.targets = [config.target, { ...config.target, baselineRef: 'v5.7.0', candidateRef: 'HEAD' }];
  const runId = 'two';
  const actions: string[] = [];
  const printed: string[] = [];
  let fail = true;
  const crew: typeof runCrew = async (options) => {
    const work = join(options.config.paths.stateDir, options.runId, 'work');
    await mkdir(work, { recursive: true });
    await writeFile(join(work, 'source.js'), 'checkout');
    actions.push(`${options.runId}:${options.config.target.candidateRef}`);
    return runCrew({ ...options, handlers: { async matrix() {
      if (fail && options.runId.endsWith('-2')) throw new Error('simulated failure');
      return 'matrix ran';
    } } });
  };
  const pruned: string[] = [];
  const options = { config, runId, print: (line: string) => printed.push(line), crew, prune: async (id: string) => { pruned.push(id); } };
  await assert.rejects(runNight(options), /Unfinished comparisons or reports: two-target-2/);
  assert.equal(await readFile(join(config.paths.stateDir, 'two-target-2', 'work', 'source.js'), 'utf8'), 'checkout');
  const original = readRunLog(config.paths.runsDir, 'two-target-1');
  assert.ok(original.some(({ event }) => event === 'run.finished'));
  assert.match(await nightStatus(config, runId), /two-target-1: phase complete[\s\S]*two-target-2: phase matrix\nQueue: queued=0 leased=0 done=0 failed=0 dead=0/);
  assert.doesNotMatch(await readFile(join(config.paths.stateDir, runId, 'night.json'), 'utf8'), /must-not-save-token/);
  assert.doesNotMatch(await readFile(join(config.paths.stateDir, 'two-target-2', 'night-config.json'), 'utf8'), /must-not-save-token/);
  assert.equal((await nightRuns(config, 'two-target-2'))[0]?.config.target.candidateRef, 'HEAD');
  const snapshot = await nightRuns(config, runId);
  assert.deepEqual(snapshot.map(({ config }) => config.target.candidateRef), ['v5.7.0', 'HEAD']);
  config.targets.reverse();
  fail = false;
  assert.equal(await runNight(options), runId);
  assert.deepEqual(actions, ['two-target-1:v5.7.0', 'two-target-2:HEAD', 'two-target-2:HEAD']);
  // Volumes are reclaimed once per finished comparison, never for the failed attempt.
  assert.deepEqual(pruned, ['two-target-1', 'two-target-2']);
  await assert.rejects(readFile(join(config.paths.stateDir, 'two-target-1', 'work', 'source.js')), /ENOENT/);
  assert.ok(readRunLog(config.paths.runsDir, 'two-target-2').some(({ event }) => event === 'volumes.pruned'));
  assert.deepEqual(readRunLog(config.paths.runsDir, 'two-target-1'), original);
  assert.ok(printed.some((line) => line === 'two-target-1: already finished; skipped'));
  assert.ok(readRunLog(config.paths.runsDir, 'two-target-2').some(({ event, detail }) => event === 'run.resumed' && detail === 'from phase matrix'));
  assert.match(await readFile(join(config.paths.runsDir, 'two-target-2', 'morning-report.md'), 'utf8'), /end: .*; wall-clock:/);
});

test('night writes heartbeat queue counts at five-minute intervals and clears its timer', async (t) => {
  const { config } = await fixture(t);
  t.mock.timers.enable({ apis: ['setInterval'] });
  let ready = () => {};
  const started = new Promise<void>((resolve) => { ready = resolve; });
  let release = () => {};
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  const runId = 'beat';
  const completion = runNight({ config, runId, print() {}, prune: async () => {}, crew: (options) => runCrew({ ...options, handlers: {
    async matrix({ queue }) {
      queue.enqueueOnce('one', {});
      ready();
      await waiting;
      return null;
    },
  } }) });
  try {
    await started;
    const heartbeats = () => readRunLog(config.paths.runsDir, runId).filter(({ event }) => event === 'heartbeat');
    t.mock.timers.tick(299_999);
    assert.deepEqual(heartbeats(), []);
    t.mock.timers.tick(1);
    assert.equal(heartbeats().length, 1);
    t.mock.timers.tick(300_000);
    assert.deepEqual(heartbeats().map(({ agent, phase, detail }) => [agent, phase, detail]), Array(2).fill([
      'crew', 'matrix', { queued: 1, leased: 0, done: 0, failed: 0, dead: 0 },
    ]));
    release();
    await completion;
    t.mock.timers.tick(300_000);
    assert.equal(heartbeats().length, 2);
  } finally { release(); await completion; }
});

test('SIGTERM records run.interrupted before exiting and keeps the run resumable', { timeout: 60_000 }, async (t) => {
  const { config, dir } = await fixture(t);
  const runId = 'terminating';
  const child = fork(new URL('./fixtures/night-child.js', import.meta.url), [dir, runId], { silent: true });
  const closed = once(child, 'close');
  try {
    const result = await Promise.race([once(child, 'message'), closed]);
    assert.equal(result[0], 'matrix');
    if (process.platform === 'win32') child.send('SIGTERM');
    else assert.ok(child.kill('SIGTERM'));
    assert.deepEqual(await closed, [143, null]);
    const entries = readRunLog(config.paths.runsDir, runId);
    const last = entries.at(-1);
    assert.equal(last?.event, 'run.interrupted');
    assert.equal(last?.detail, 'SIGTERM');
    assert.equal(last?.phase, 'matrix');
    await runNight({ config, runId, print() {}, prune: async () => { throw new Error('docker unavailable'); } });
    const resumed = readRunLog(config.paths.runsDir, runId);
    assert.deepEqual(resumed.slice(0, entries.length), entries);
    assert.equal(resumed.at(-2)?.event, 'run.finished');
    assert.deepEqual([resumed.at(-1)?.event, resumed.at(-1)?.detail], ['volumes.kept', 'docker unavailable']);
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    await closed;
  }
});

test('night rejects invalid time budgets before touching run files', async (t) => {
  const { config } = await fixture(t);
  for (const hours of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1_000]) {
    await assert.rejects(runNight({ config, runId: 'invalid', hours }), /--hours/);
  }
  assert.deepEqual(await nightRuns(config, 'invalid'), [{ config, runId: 'invalid' }]);
});

test('each comparison tests dependents at its own commits and skips ones that did not exist yet', async (t) => {
  const { config } = await fixture(t);
  config.dependents = ['old', 'new', 'steady'].map((npmName) => ({ npmName, repoUrl: `https://github.com/fixture/${npmName}` }));
  config.targets = [{ ...config.target, dependentRefs: { old: { ref: 'abc123', testCommand: 'npm run old' }, new: null } }, config.target];
  await runNight({ config, runId: 'asof', print() {}, prune: async () => {}, crew: (options) => runCrew({ ...options, handlers: { async scout() { return null; }, async matrix() { return null; } } }) });
  const [then, now] = await nightRuns(config, 'asof');
  assert.deepEqual(then?.config.dependents.map(({ ref, skip }) => ref ?? skip), ['abc123', 'did not exist yet when the candidate was released', undefined]);
  assert.equal(then?.config.dependents[0]?.testCommand, 'npm run old');
  assert.deepEqual(now?.config.dependents.map(({ ref, skip }) => ref ?? skip), [undefined, undefined, undefined]);
  // Someone who only has the results, such as a reader of the repository, still sees the right versions.
  await rm(config.paths.stateDir, { recursive: true });
  const shared = await nightRuns({ ...config, target: { ...config.target, candidateRef: 'other' } }, 'asof');
  assert.deepEqual(shared.map(({ runId, config }) => [runId, config.target.candidateRef]),
    [['asof-target-1', config.targets[0]?.candidateRef], ['asof-target-2', config.targets[1]?.candidateRef]]);
});
