import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { scriptedModel } from '@future-agi/omega-core/testing';
import { omegaAgent, redact, resolveOpenAI } from '../src/crew/agents.js';
import { artifact } from '../src/crew/artifacts.js';
import { bisectCluster, bisectPhase } from '../src/crew/bisect.js';
import { fixBranch, fixCluster, fixerPhase, type FixWorker } from '../src/crew/fixer.js';
import { emptyGate } from '../src/crew/gatekeeper.js';
import { summaryPhase } from '../src/crew/handlers.js';
import { clusterFailures, failureSignature, judgeGroup, judgePhase } from '../src/crew/judge.js';
import { runCrew, type PhaseContext } from '../src/crew/pipeline.js';
import { verificationVerdict, verifyPhase } from '../src/crew/verify.js';
import type { DependentResult } from '../src/runner/dependent.js';
import { readJson, writeJsonAtomic } from '../src/state/atomic.js';
import { openJobQueue } from '../src/state/job-queue.js';
import { RunLog } from '../src/state/run-log.js';
import { fixtureConfig } from './fixtures/crew.js';

const runId = 'phases';
const pass = { status: 'pass' as const, exitCode: 0, durationMs: 5, logTail: ['OK'] };
const failed = ['TypeError: /work/app/fixture.js received 42 at 0xaa', '    at dep (/work/app/test.js:42:9)'];
function member(npmName: string, durationMs = 20, logTail = failed): DependentResult {
  return { npmName, commit: 'test-commit', verdict: 'newly-broken', baseline: [pass],
    candidate: [{ ...pass, durationMs, status: 'fail', exitCode: 1, logTail }] };
}
const commits = Array.from({ length: 7 }, (_, i) => ({ sha: `c${i}`, subject: `commit ${i}`, changedFiles: ['index.js'], authorDate: '2026-01-01' }));
const culprit = commits[3]!;
const pr = { number: 3, url: 'https://github.com/fixture/fixture/pull/3' };
const receipt = { session_id: 'sess_fixture', outcome: 'success', exit_classification: 'success', usage: { input_tokens: 10 } };

async function fixture(t: TestContext, rows: DependentResult[] = []) {
  const dir = await mkdtemp(join(tmpdir(), 'blastradius-phases-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = await fixtureConfig(dir);
  const queue = await openJobQueue(config.paths, runId);
  for (const row of rows) {
    queue.enqueueOnce(row.npmName, {});
    const lease = queue.lease();
    assert.ok(lease);
    await queue.complete(lease, row);
  }
  const context: PhaseContext = { config, runId, queue, log: new RunLog(config.paths.runsDir, runId), outputs: {} };
  return { context, dir };
}

function decision(cluster: string) {
  return { cluster, blame: 'library-regression' as const, confidence: 0.8, reproSnippet: 'require("fixture").parse("hello")',
    explanation: 'A regular input now throws.' };
}

test('normalizes error paths, addresses and line numbers, but keeps the first application frame', () => {
  const a = member('a');
  const b = member('b', 2, ['TypeError: C:\\dev\\fixture.js received 103 at 0x09af', 'at loader (node:internal:2:3)',
    'at package (/work/node_modules/pkg/index.js:1:2)', 'at dep (C:\\root\\test.js:99:2)']);
  const c = member('c', 2, ['TypeError: ./fixture.js received 9 at 0x155', 'at other (/tmp/spec.js:2:1)']);
  assert.equal(failureSignature(a), 'typeerror: <path> received <n> at <hex> | dep test.js');
  assert.equal(failureSignature(a), failureSignature(b));
  assert.notEqual(failureSignature(a), failureSignature(c));
  assert.equal(clusterFailures([a, b, c, { ...a, verdict: 'flaky' }]).length, 2);
  assert.match(failureSignature(member('unknown', 1, [])), /unknown failure.*no app frame/);
});

test('HTTP userinfo redaction preserves the prior match boundaries', () => {
  const examples = [
    ['http://alice:abc123@host/path', 'https://[redacted]@host/path'],
    ['HTTPS://alice:a:b@host and https://a:@host', 'https://[redacted]@host and https://a:@host'],
    ['http://:value@host http://::value@host', 'http://:value@host https://[redacted]@host'],
    ['https://alice@host https://alice::@host', 'https://alice@host https://[redacted]@host'],
    ['http://alice:a b@host http://alice:a/b@host', 'http://alice:a b@host http://alice:a/b@host'],
  ] as const;
  for (const [input, expected] of examples) assert.equal(redact(input), expected);
});

test('Judge frame parsing preserves the first file and function matches', () => {
  const examples = [
    ['at async load (C:\\dev\\app.test.ctsx:12:9)', 'async load app.test.ctsx'],
    ['at /work/plain.mjs:12:9', 'plain.mjs'],
    ['at run (read.txt:42) (./ok.jsx:1:2)', 'run ok.jsx'],
    ['at run (/work/bad.js:x) (./ok.ts:1:2)', 'run ok.ts'],
    ['at run   \n (/work/fn.ts:3)', 'run fn.ts'],
    ['at run\n above (/work/fn.ts:3)', 'fn.ts'],
    ['at   (no source)', ''],
    ['at (/work/.js:3)', '(no app frame)'],
    ['at fn (/work/example.json:3)', 'fn'],
  ] as const;
  for (const [frame, expected] of examples) {
    assert.equal(failureSignature(member('fixture', 1, ['TypeError: broken', frame])), `typeerror: broken | ${expected}`);
  }
});

test('userinfo and stack-frame scanners finish promptly on long near-misses', () => {
  const long = 'x'.repeat(200_000);
  const url = `http://${':'.repeat(150_000)}${long}`;
  const frame = `at ${long}.tsx:x${' '.repeat(150_000)}[not a frame]`;
  const start = performance.now();
  assert.equal(redact(url), url);
  assert.equal(failureSignature(member('fixture', 1, ['TypeError: broken', frame])), 'typeerror: broken | (no app frame)');
  assert.ok(performance.now() - start < 2_000, 'scanners should take well under two seconds');
});

test('Judge retries invalid Omega outputs, trims long explanations, and overrides clear infrastructure errors', async (t) => {
  const { context } = await fixture(t, [member('slow'), member('fast', 1), member('fast-tie', 1)]);
  const group = clusterFailures([member('slow')])[0]!;
  const output = JSON.stringify(decision(group.cluster));
  const scripted = scriptedModel({ turns: [{ content: 'invalid JSON' }, { content: output }] });
  const judge = judgePhase(omegaAgent('ignored', async () => scripted), async () => commits);
  const verdicts = await judge(context);
  assert.equal(scripted.calls, 2);
  assert.deepEqual(await judge(context), verdicts);
  assert.equal(scripted.calls, 2);
  assert.equal((await readJson<{ fastest: string }[]>(artifact(context, 'judge.json')))?.[0]?.fastest, 'fast');
  const bad = { ...decision('another'), confidence: 1.5, explanation: 'One. Two. Three. Four.' };
  const prompts: string[] = [];
  await assert.rejects(judgeGroup(group, '', async (_role, _instructions, input) => { prompts.push(input); return JSON.stringify(bad); }),
    /invalid JSON 3 times/);
  assert.equal(prompts.length, 3);
  assert.match(prompts[1]!, /confidence: too_big/);
  assert.ok(!prompts[1]!.includes('One. Two.'), 'corrections must not echo model output');
  const long = await judgeGroup(group, '', async () => JSON.stringify({ ...decision(group.cluster), explanation: bad.explanation }));
  assert.equal(long.explanation, 'One. Two. Three.');
  const typeBreak = { ...decision(group.cluster), blame: 'library-regression', reproSnippet: '' };
  assert.equal((await judgeGroup(group, '', async () => `\`\`\`json\n${JSON.stringify(typeBreak)}\n\`\`\``)).reproSnippet, '');
  assert.match(failureSignature(member('types', 1, ['lib/fxp.d.cts(732,1): error TS1435: Unknown keyword or identifier.'])),
    /^error ts1435: unknown keyword or identifier\./);
  const infra = clusterFailures([member('infra', 1, ['npm error code EAI_AGAIN'])])[0]!;
  assert.equal((await judgeGroup(infra, '', async () => assert.fail('infra must not call agent'))).blame, 'environment');
  const retest = bisectPhase(() => async (_dependent, sha) => commits.findIndex((entry) => entry.sha === sha) < 3 ? 'pass' : 'fail');
  assert.deepEqual(await retest(context), [{ cluster: group.cluster, culprit, probeCount: 4 }]);
});

test('Bisect resumes after a persisted probe, handles a passing candidate and stops on infrastructure', async (t) => {
  const { dir } = await fixture(t);
  const calls: string[] = [];
  const opts: Parameters<typeof bisectCluster>[0] = { commits, cluster: { cluster: 'fixture', fastest: 'fast' }, path: join(dir, 'bisect.json'),
    async retest(name, sha) { assert.equal(name, 'fast'); calls.push(sha); return Number(sha.slice(1)) < 3 ? 'pass' : 'fail'; },
    onProbe: () => { throw new Error('simulated kill'); },
  };
  await assert.rejects(bisectCluster(opts), /simulated kill/);
  const done = await bisectCluster({ ...opts, onProbe() {} });
  assert.deepEqual(done, { cluster: 'fixture', culprit, probeCount: 4 });
  assert.equal(new Set(calls).size, calls.length);
  assert.deepEqual(await bisectCluster(opts), done);
  assert.equal((await bisectCluster({ ...opts, path: join(dir, 'empty.json'), commits: [] })).culprit, null);
  assert.equal((await bisectCluster({ ...opts, path: join(dir, 'pass.json'), async retest() { return 'pass'; }, onProbe() {} })).culprit, null);
  const broken = { ...opts, path: join(dir, 'timeout.json'), async retest() { return 'timeout' as const; } };
  await assert.rejects(bisectCluster(broken), /simulated kill/);
  const timedOut = await bisectCluster({ ...broken, onProbe() {}, async retest() { assert.fail('terminal probe must be reused'); } });
  assert.match(timedOut.unresolved ?? '', /did not yield pass or fail \(timeout\)/);
  assert.equal(timedOut.culprit, null);
});

test('Fixer checkpoints Tirion, resumes a failed round, and hands gate issues back before verifying', async (t) => {
  const { context } = await fixture(t, [member('broken'), { ...member('green'), verdict: 'compatible' }]);
  const cluster = { ...decision('fixture'), signature: 'fixture', dependents: ['broken'], fastest: 'broken', failingTail: failed };
  await writeJsonAtomic(artifact(context, 'judge.json'), [cluster]);
  const events: string[] = [];
  const issue = { file: 'index.js', line: 2, rule: 'js:42', message: 'Extract this helper' };
  let interrupt = true;
  let rounds = 0;
  const worker: FixWorker = {
    async prepare() { events.push('prepare'); }, async head() { return 'parent'; },
    async prompt(number, previous) {
      if (number === 3) assert.deepEqual(previous?.gate.issues, [issue]);
      return `round ${number}`;
    },
    async tirion(number, prompt) {
      assert.equal(prompt, `round ${number}`);
      events.push(`tirion${number}`);
      return number === 1 ? { ...receipt, outcome: 'failed' } : receipt;
    },
    async tests() { return { passed: true, feedback: '' }; }, async commit() { return `fix${++rounds}`; }, async prove() { return { passed: true, feedback: '' }; },
    async publish(sha) {
      if (interrupt) { interrupt = false; throw new Error('simulated kill'); }
      events.push(`push:${sha}`);
      return pr;
    },
    async gate(_pr, sha) { return sha === 'fix1' ? { ...emptyGate('failed'), issues: [issue], issueCount: 1 } : emptyGate('passed'); },
  };
  const job = { context, cluster, culprit, candidate: 'candidate', branch: fixBranch(runId, cluster.cluster) };
  await assert.rejects(fixCluster(job, worker), /simulated kill/);
  const fix = fixerPhase(() => worker, async () => {
    const build = { sha: 'candidate', ref: 'candidate', tarball: 'fake.tgz', builtBundle: true };
    return { baseline: build, candidate: build };
  });
  await writeJsonAtomic(artifact(context, 'bisect.json'), [{ cluster: cluster.cluster, culprit, probeCount: 3 }]);
  await fix(context);
  assert.deepEqual(events, ['prepare', 'tirion1', 'tirion2', 'prepare', 'push:fix1', 'tirion3', 'push:fix2']);
  const tested: string[] = [];
  const verify = verifyPhase(() => async (name, sha) => { assert.equal(sha, 'fix2'); tested.push(name); return 'pass'; });
  const verified = await verify(context);
  assert.equal(JSON.stringify(verified).includes('fix-proven'), true);
  assert.deepEqual(await verify(context), verified);
  assert.deepEqual(tested, ['broken', 'green']);
  assert.deepEqual(await readJson(artifact(context, 'approvals.json')), [{ pr, cluster: 'fixture', status: 'awaiting-human' }]);
  assert.deepEqual(await summaryPhase({ ...context, outputs: { verify: verified } }), {
    matrix: context.queue.counts(), verdicts: { 'newly-broken': 1, compatible: 1 }, clusters: 1, proven: 1, unproven: 0,
  });
});

test('verification uses locale order but still reads the original per-dependent checkpoint', async (t) => {
  const names = ['green-a', 'green_a'];
  const { context } = await fixture(t, names.map((name) => ({ ...member(name), verdict: 'compatible' })));
  await writeJsonAtomic(artifact(context, 'judge.json'), [{ ...decision('fixture'), dependents: ['broken'] }]);
  await writeJsonAtomic(artifact(context, 'fixer.json'), [{ cluster: 'fixture', attempts: [{
    pr, sha: 'fix', gate: emptyGate('passed'), libraryTests: true,
  }] }]);
  await writeJsonAtomic(artifact(context, 'verify', 'verify-fixture-1-fix.json'), 'fail');
  const called: string[] = [];
  const verify = verifyPhase(() => async (name) => { called.push(name); return 'pass'; });
  const result = await verify(context);
  assert.deepEqual(called, ['broken', 'green_a']);
  const order = [...names].sort((a, b) => a.localeCompare(b));
  assert.deepEqual(result, [{ cluster: 'fixture', sha: 'fix', pr, verdict: 'fix-unproven',
    reasons: ['green-a (compatible): fail'], tests: [{ dependent: 'broken', was: 'newly-broken', status: 'pass' },
      ...order.map((dependent) => ({ dependent, was: 'compatible', status: dependent === 'green-a' ? 'fail' : 'pass' }))] }]);
});

test('verification requires all four gates, and default phases complete an empty run', async (t) => {
  const broken = { dependent: 'broken', was: 'newly-broken' as const, status: 'pass' as const };
  const green = { dependent: 'green', was: 'compatible' as const, status: 'pass' as const };
  assert.deepEqual(verificationVerdict([broken, green], true, 'passed'), { verdict: 'fix-proven', reasons: [] });
  assert.equal(verificationVerdict([{ ...broken, status: 'fail' }, { ...green, status: 'timeout' }], false, 'unverified').reasons.length, 4);
  assert.equal(verificationVerdict([], true, 'passed').verdict, 'fix-unproven');
  const { context: { config } } = await fixture(t);
  config.dependents = [];
  const result = await runCrew({ config, runId: 'empty' });
  assert.equal(result.status, 'succeeded');
  assert.deepEqual(await readJson(join(config.paths.runsDir, 'empty', 'approvals.json')), []);
});

test('model resolution prefers the Omega binding and only falls back to the environment when needed', async (t) => {
  const { dir } = await fixture(t);
  const env = { OMEGA_HOME: dir, OPENAI_API_KEY: 'fixture-api-key' };
  assert.equal((await resolveOpenAI('gpt-4o-mini', env)).id, 'openai:gpt-4o-mini');
  await writeFile(join(dir, 'connect.json'), JSON.stringify({ credentials: { openai: { authMode: 'oauth', secret: 'fixture', meta: { chatgptAccountId: 'test' } } } }));
  assert.equal((await resolveOpenAI('gpt-4o-mini', env)).id, 'gpt-4o-mini');
  await writeFile(join(dir, 'connect.json'), JSON.stringify({ credentials: { openai: { authMode: 'oauth', secret: 'fixture', expiresAt: 0 } } }));
  await assert.rejects(resolveOpenAI('gpt-4o-mini', { OMEGA_HOME: dir }), /No usable Omega OpenAI login/);
  await assert.rejects(omegaAgent('test', async () => scriptedModel({ turns: [() => { throw new Error('provider failed'); }] }))('probe', 'Test', 'Test'), /request failed/);
});

test('the same TypeScript error forms one cluster whatever format or colours the runner prints', () => {
  const plain = member('plain', 1, ["node_modules/lib/x.d.cts(732,1): error TS1435: Unknown keyword or identifier. Did you mean 'declare'?"]);
  const pretty = member('pretty', 1, ["\u001b[96mnode_modules/lib/x.d.cts\u001b[0m:\u001b[93m732\u001b[0m:\u001b[93m1\u001b[0m - \u001b[91merror\u001b[0m\u001b[90m TS1435: \u001b[0mUnknown keyword or identifier. Did you mean 'declare'?", '\u274c 1 script failed.']);
  assert.equal(failureSignature(pretty), failureSignature(plain));
  assert.deepEqual(clusterFailures([plain, pretty]).map(({ members }) => members.length), [2]);
  assert.match(failureSignature(member('vitest', 1, ["\u001b[31m\u001b[1mError\u001b[22m: Invalid character '#' in entity name\u001b[39m"])), /^error: invalid character/);
});

test('Fixer sends a fix that still breaks a dependent back to Tirion before opening a pull request', async (t) => {
  const { context } = await fixture(t);
  const cluster = { ...decision('fixture'), signature: 'fixture', dependents: ['aws'], fastest: 'aws', failingTail: failed };
  const events: string[] = [];
  const worker: FixWorker = {
    async prepare() {}, async head() { return 'parent'; },
    async prompt(number, previous) { events.push(`prompt${number}:${previous?.feedback ?? ''}`); return 'plan'; },
    async tirion() { return receipt; }, async tests() { return { passed: true, feedback: '' }; },
    async commit() { return `fix${events.filter((event) => event.startsWith('prompt')).length}`; },
    async prove(sha) { return sha === 'fix1' ? { passed: false, feedback: 'aws still fails: #10' } : { passed: true, feedback: '' }; },
    async publish(sha) { events.push(`publish:${sha}`); return pr; }, async gate() { return emptyGate('passed'); },
  };
  const { attempts } = await fixCluster({ context, cluster, culprit, candidate: 'candidate', branch: 'fixture' }, worker);
  assert.deepEqual(events, ['prompt1:', 'prompt2:aws still fails: #10', 'publish:fix2']);
  assert.deepEqual(attempts.map(({ pr: opened, gate }) => [opened !== null, gate.gate]), [[false, 'unverified'], [true, 'passed']]);
});
