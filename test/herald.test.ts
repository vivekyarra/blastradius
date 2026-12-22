import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { emptyGate } from '../src/crew/gatekeeper.js';
import { breakNames, generateReport, verdictSummary } from '../src/crew/herald.js';
import { workName } from '../src/runner/dependent.js';
import { plainText } from '../src/text.js';
import { writeJsonAtomic } from '../src/state/atomic.js';
import { fixtureConfig } from './fixtures/crew.js';

async function reportFixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'blastradius-herald-'));
  t.after(() => rm(dir, { recursive: true }));
  const config = await fixtureConfig(dir);
  const runId = 'fixture';
  const run = { config, runId };
  const root = join(config.paths.runsDir, runId);
  const json = (path: string, value: unknown) => writeJsonAtomic(join(root, path), value);
  return { run, json, root };
}

const pass = { status: 'pass', durationMs: 12, exitCode: 0, logTail: [] };
const fail = { ...pass, status: 'fail', exitCode: 1, logTail: ['FAIL compatibility <script>'] };

async function events(root: string, rows: [string, string, unknown?][]) {
  await writeFile(join(root, 'log.jsonl'), rows.map(([phase, event, detail], i) => JSON.stringify({
    phase, event, detail, seq: i + 1, runId: 'fixture', agent: 'crew', ts: `2026-06-24T03:${10 + i}:00.000Z`,
  })).join('\n') + '\n');
}

test('Herald reports recorded evidence, unverified gates and restarts in Markdown, HTML and terminal', async (t) => {
  const { run, json, root } = await reportFixture(t);
  const npmName = '@aws-sdk/xml-builder';
  await json('results/aws.json', { npmName, baseline: [pass], candidate: [fail, fail], verdict: 'newly-broken', weeklyDownloads: 12345 });
  await json('results/green.json', { npmName: 'green', baseline: [pass], candidate: [pass], verdict: 'compatible' });
  await json('results/flaky.json', { npmName: 'flaky', baseline: [pass], candidate: [fail, pass], verdict: 'flaky' });
  await json('results/infra.json', { npmName: 'infra', baseline: [], candidate: [], verdict: 'infra-error', error: 'Docker down\nignored multiline' });
  await json('judge.json', [{ cluster: 'cluster-a', blame: 'library-regression', explanation: 'Existing callers now fail.', dependents: [npmName] }]);
  await json('bisect/cluster-a.json', { culprit: { sha: 'deadbeefdeadbeef', subject: 'Change API behaviour' }, probes: [{}, {}] });
  const pr = { number: 42, url: 'https://github.com/maintainer/fork/pull/42' };
  const receipt = { session_id: 'tirion-fixture', outcome: 'completed', exit_classification: 'success',
    usage: { input_tokens: 100, output_tokens: 20, 'session.total_tokens': 120, cached_input_tokens: 5, model_requests: 2 } };
  await json('fixer/cluster-a-attempt1.json', receipt);
  await json('fixer/cluster-a-checkpoint1.json', { number: 1, tirion: receipt, libraryTests: true, pr, gate: emptyGate('unverified') });
  await json('verify.json', [{ cluster: 'cluster-a', verdict: 'fix-unproven', reasons: ['Quality gate: unverified'], tests: [
    { dependent: npmName, was: 'newly-broken', status: 'pass' }, { dependent: 'green', was: 'compatible', status: 'pass' },
  ] }]);
  await json('approvals.json', [{ pr, cluster: 'cluster-a', status: 'awaiting-human' }]);
  await events(root, [['run', 'run.started'], ['matrix', 'run.interrupted', 'SIGTERM'], ['run', 'run.resumed', 'from phase matrix'],
    ['run', 'resume.queue', { done: 1 }], ['matrix', 'job.dead-lettered'], ['judge', 'model.requested'], ['run', 'run.finished']]);
  const { markdownPath, htmlPath, terminal } = await generateReport(run);
  const markdown = await readFile(markdownPath, 'utf8');
  assert.deepEqual(markdown.match(/^#{1,2} .+$/gm), [
    '# Shipping v5.7.0 would break 1 of 2 dependents (12,345 weekly downloads)', '## Needs you', '## Breaks found', '## Fixes',
    '## What went wrong tonight', '## Night stats',
  ]);
  for (const line of [
    '- Restarts: 1 recorded.', '- 2026-06-24T03:11:00.000Z run.interrupted — SIGTERM',
    '- 2026-06-24T03:12:00.000Z run.resumed — from phase matrix', '1 acknowledged jobs retained on resume',
    'gate was not verified', '1 broken → 1 now passing, 1 compatible → 1 still passing', 'flaky — its result changed between identical runs; excluded',
    'tokens: 120 recorded', '1 crew requests logged; Tirion: 2 recorded', 'Bisect probes: 2', 'wall-clock: 360s',
    'not proven yet, ready for your review', '**1** project breaks · **2** projects compared · **0 of 1** fixes proven',
    '| @aws-sdk/xml-builder | passes 1 of 1 | fails 2 of 2 | passes | [PR \\#42]'.replace('\\#', '#'), '/commit/deadbeefdeadbeef', 'Docker down',
  ]) assert.ok(markdown.includes(line), line);
  const html = await readFile(htmlPath, 'utf8');
  assert.match(html, /<style>[^<]*prefers-color-scheme:dark/);
  assert.match(html, /name="viewport"/);
  assert.match(html, /<main class="break">[\s\S]*<td class="bad">fails 2 of 2<\/td><td class="good">passes<\/td>/);
  assert.match(html, /FAIL compatibility &lt;script&gt;/);
  assert.match(html, /https:\/\/sonarcloud\.io\/summary\/new_code\?id=vivekyarra_fast-xml-parser&amp;pullRequest=42/);
  assert.doesNotMatch(html, /<(?:img|script|link)\b|@import|url\(/i);
  assert.match(terminal, /Shipping v5.7.0.*\nNeeds you:\n  fix PR #42: https:/);
  assert.equal((await generateReport(run)).terminal, terminal);
});

test('Herald distinguishes a clean tested comparison from no evidence or unknown downloads', async (t) => {
  const { run, json, root } = await reportFixture(t);
  await assert.rejects(generateReport(run), /No run evidence/);
  await json('results/green.json', { npmName: 'green', baseline: [pass], candidate: [pass], verdict: 'compatible' });
  await events(root, [['run', 'run.started'], ['matrix', 'finished', { dead: 0 }]]);
  assert.match((await generateReport(run)).terminal, /^No dependent breaks: v5.7.0 looks safe for the 1 dependents tested/);
  await events(root, [['run', 'run.started'], ['matrix', 'finished', { dead: 1 }]]);
  assert.match((await generateReport(run)).terminal, /^No dependent breaks confirmed/);
  await json('results/broken.json', { npmName: 'broken', baseline: [pass], candidate: [fail], verdict: 'newly-broken' });
  const result = await generateReport(run);
  assert.match(result.terminal, /^Shipping v5.7.0 would break 1 of 2 dependents \(weekly downloads unavailable\)/);
  assert.match(await readFile(result.markdownPath, 'utf8'), /broken: recorded matrix break; no judge finding saved/);
});

test('Herald compares verified gate issue lists without claiming a fix from an unverified analysis', async (t) => {
  const { run, json } = await reportFixture(t);
  await json('results/green.json', { npmName: 'green', baseline: [pass], candidate: [pass], verdict: 'compatible' });
  const issue = { rule: 'js:2', file: 'source.js', message: 'Extract helper', line: 1 };
  const tirion = { session_id: null, outcome: 'success', exit_classification: 'success', usage: { 'session.tokens.input_tokens': 10, 'session.tokens.output_tokens': 20 } };
  await json('fixer.json', [{ cluster: 'cluster-a', attempts: [
    { number: 1, tirion, pr: null, libraryTests: true, gate: { ...emptyGate('failed'), issueCount: 1, issues: [issue] } },
    { number: 2, tirion, pr: null, libraryTests: true, gate: emptyGate('passed') },
  ] }]);
  const { markdownPath } = await generateReport(run);
  const text = await readFile(markdownPath, 'utf8');
  assert.match(text, /1 new issues reported; issues fixed not verifiable/);
  assert.match(text, /0 new issues reported; 1 prior issues no longer reported/);
  assert.match(text, /tokens: 60 recorded/);
  assert.match(text, /Tirion: 0 recorded \(2 receipts missing usage\)/);
});

test('Herald counts every verdict separately so exclusions never hide inside infrastructure errors', () => {
  const rows = (['newly-broken', 'compatible', 'compatible', 'timeout', 'not-a-dependent', 'install-failed', 'unavailable', 'infra-error'] as const)
    .map((verdict) => ({ verdict }));
  assert.equal(verdictSummary(rows), 'Verdicts (8 dependents): 1 newly-broken, 2 compatible, 1 timeout, 1 install-failed, 1 not-a-dependent, 1 unavailable, 1 infra-error.');
  assert.equal(verdictSummary([]), 'Verdicts (0 dependents): none recorded.');
});

test('Herald strips terminal colours so failing test lines read cleanly', () => {
  assert.equal(plainText('\u001b[31m\u001b[1m×\u001b[22m parses XML\u001b[39m 5\u001b[2mms\u001b[22m'), '× parses XML 5ms');
  assert.equal(plainText('values[31m] stay'), 'values[31m] stay');
});

test('Herald names breaks by number and project instead of cluster hashes', () => {
  const nameOf = breakNames([{ cluster: 'f8c0', dependents: ['a', 'b'] }, { cluster: 'ffb0', dependents: ['@aws-sdk/xml-builder'] }]);
  assert.deepEqual(['f8c0', 'ffb0', 'other'].map(nameOf), ['Break 1 (2 projects)', 'Break 2 (@aws-sdk/xml-builder)', 'other']);
});

test('a report rebuilt without the raw logs keeps the same comparison', async (t) => {
  const { run, json, root } = await reportFixture(t);
  await json('results/known.json', { npmName: 'known', baseline: [fail, fail], candidate: [fail], verdict: 'baseline-broken' });
  await json('results/lost.json', { npmName: 'lost', baseline: [fail, fail], candidate: [fail], verdict: 'baseline-broken' });
  await events(root, [['matrix', 'finished', { done: 2 }]]);
  const jobs = join(root, 'jobs', workName('known'));
  await mkdir(jobs, { recursive: true });
  for (const step of ['baseline-1', 'baseline-2', 'candidate-1']) await writeFile(join(jobs, `${step}.log`), '  69 passing (1s)\n  1 failing\n  1) old failure\n');
  const { terminal, markdownPath } = await generateReport(run);
  const markdown = await readFile(markdownPath, 'utf8');
  assert.match(markdown, /known \(69 pass, 1 known failure\)/);
  assert.match(markdown, /lost: baseline-broken/, 'a project without evidence stays excluded');
  await rm(join(root, 'jobs'), { recursive: true });
  assert.equal((await generateReport(run)).terminal, terminal);
  assert.equal(await readFile(markdownPath, 'utf8'), markdown);
});
