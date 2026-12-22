import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, mock, test, type TestContext } from 'node:test';
import type { PhaseContext } from '../src/crew/pipeline.js';
import type { libraryPacker as realPacker } from '../src/library/packer.js';
import { showsNetworkTrouble, type DependentResult, type retestDependent as realRetest } from '../src/runner/dependent.js';
import type { SandboxResult, SandboxRunner } from '../src/runner/docker.js';
import { openJobQueue } from '../src/state/job-queue.js';
import { NetworkGuard } from '../src/state/network.js';
import { RunLog } from '../src/state/run-log.js';
import { fixtureConfig } from './fixtures/crew.js';

const sandbox: SandboxRunner = {
  async run() { assert.fail('unexpected Docker run'); },
  async removeVolume() { assert.fail('unexpected Docker volume removal'); },
};
const tarball = 'fixture-library.tgz';
const packAt = mock.fn<ReturnType<typeof realPacker>['packAt']>(async (ref) =>
  ({ ref, sha: ref, tarball, builtBundle: false }));
export const dockerSandbox = () => sandbox;
export const libraryPacker = () => ({ packAt });
export const retestDependent = mock.fn<typeof realRetest>(async () => assert.fail('unexpected dependent retest'));
export { showsNetworkTrouble };

let retest: typeof import('../src/crew/retest.js');
before(async () => {
  const target = new URL('../src/crew/retest.js', import.meta.url).href;
  const doubles = new Set(['../library/packer.js', '../runner/dependent.js', '../runner/docker.js']);
  // Replace only the retester's external side effects; no Docker, Git, or experimental CLI flags are needed.
  const hooks = registerHooks({ resolve(specifier, context, nextResolve) {
    if (context.parentURL === target && doubles.has(specifier)) return { url: import.meta.url, shortCircuit: true };
    return nextResolve(specifier, context);
  } });
  try { retest = await import('../src/crew/retest.js'); } finally { hooks.deregister(); }
});

const dependent = { npmName: 'target', repoUrl: 'https://github.com/fixture/target' };
const pinned = 'matrix-checkout';
const pass: SandboxResult = { status: 'pass', durationMs: 5, exitCode: 0, logTail: ['ok'] };
const fail: SandboxResult = { ...pass, status: 'fail', exitCode: 1, logTail: ['AssertionError: unexpected output'] };

async function fixture(t: TestContext, matrix: [string, string | null][]) {
  packAt.mock.resetCalls();
  retestDependent.mock.resetCalls();
  retestDependent.mock.mockImplementation(async () => assert.fail('unexpected dependent retest'));
  const dir = await mkdtemp(join(tmpdir(), 'blastradius-crew-retest-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = await fixtureConfig(dir);
  config.dependents = [{ ...dependent, npmName: 'unlisted-in-matrix' }, dependent];
  const runId = 'retest';
  const queue = await openJobQueue(config.paths, runId);
  for (const [npmName, commit] of matrix) {
    const result: DependentResult = { npmName, commit, verdict: 'newly-broken', baseline: [], candidate: [] };
    queue.enqueueOnce(npmName, {});
    const lease = queue.lease();
    assert.ok(lease);
    await queue.complete(lease, result);
  }
  const context: PhaseContext = { config, runId, queue, log: new RunLog(config.paths.runsDir, runId), outputs: {} };
  return context;
}

function events({ log }: PhaseContext) {
  return log.history.map(({ agent, phase, event, item, detail }) => ({ agent, phase, event, item, detail }));
}

function outage(context: PhaseContext) {
  let now = 0;
  context.network = new NetworkGuard({ now: () => now, async sleep(ms) { now += ms; },
    async probe() { return now === 0 || now >= 60_000; } });
  return () => { now = 1; };
}

test('crew retest rejects unknown dependents and missing matrix pins before packing', async (t) => {
  const context = await fixture(t, [['not-configured', pinned], [dependent.npmName, null]]);
  const run = retest.dependentRetester(context);
  for (const name of ['not-configured', 'unlisted-in-matrix', dependent.npmName]) {
    await assert.rejects(run(name, 'library-sha', 'bisect-1'), { message: `Missing matrix checkout for ${name}` });
  }
  assert.equal(packAt.mock.callCount(), 0);
  assert.equal(retestDependent.mock.callCount(), 0);
  assert.deepEqual(events(context), []);
});

test('crew retest packs the requested commit, runs the pinned checkout, and records pass or genuine failure', async (t) => {
  const context = await fixture(t, [['other', 'other-checkout'], [dependent.npmName, pinned]]);
  const disconnectOnPass = outage(context);
  retestDependent.mock.mockImplementationOnce(async () => { disconnectOnPass(); return pass; });
  assert.deepEqual(await retest.dependentRetester(context)(dependent.npmName, 'probe-sha', 'bisect-2'), pass);

  const disconnectOnFail = outage(context);
  retestDependent.mock.mockImplementationOnce(async () => { disconnectOnFail(); return fail; });
  assert.equal(await retest.makeRetest(context)(dependent.npmName, 'fix-sha', 'fix-1'), 'fail');
  assert.deepEqual(packAt.mock.calls.map(({ arguments: args }) => args), [['probe-sha'], ['fix-sha']]);
  assert.deepEqual(retestDependent.mock.calls.map(({ arguments: args }) => args), ['bisect-2', 'fix-1'].map((step) =>
    [{ config: context.config, runId: context.runId, dependent, sandbox, commit: pinned, tarball, step }]));
  assert.deepEqual(events(context), [
    { agent: 'runner', phase: 'bisect', event: 'retest.executed', item: dependent.npmName, detail: 'pass' },
    { agent: 'runner', phase: 'fix', event: 'retest.executed', item: dependent.npmName, detail: 'fail' },
  ]);
});

for (const [label, interrupted] of [
  ['network-related failure', { ...fail, logTail: ['npm error code EAI_AGAIN'] }],
  ['timeout', { ...fail, status: 'timeout', exitCode: null }],
] as const satisfies readonly [string, SandboxResult][]) {
  test(`crew retest retries a ${label} after an outage and logs only the final result`, async (t) => {
    const context = await fixture(t, [[dependent.npmName, pinned]]);
    const disconnect = outage(context);
    retestDependent.mock.mockImplementationOnce(async () => { disconnect(); return interrupted; });
    retestDependent.mock.mockImplementationOnce(async () => fail, 1);

    assert.deepEqual(await retest.dependentRetester(context)(dependent.npmName, 'verify-sha', 'recheck-1'), fail);
    assert.equal(packAt.mock.callCount(), 1);
    assert.equal(retestDependent.mock.callCount(), 2);
    assert.deepEqual(retestDependent.mock.calls[1]?.arguments, retestDependent.mock.calls[0]?.arguments);
    assert.deepEqual(events(context), [
      { agent: 'runner', phase: 'verify', event: 'retest.executed', item: dependent.npmName, detail: 'fail' },
    ]);
  });
}
