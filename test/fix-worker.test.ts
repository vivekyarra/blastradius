import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { artifact } from '../src/crew/artifacts.js';
import { emptyGate } from '../src/crew/gatekeeper.js';
import { fixBranch, type FixJob } from '../src/crew/fixer.js';
import { tirionReceipt, tirionWorker } from '../src/crew/tirion-worker.js';
import { git } from '../src/library/git.js';
import { libraryPacker } from '../src/library/packer.js';
import { dependentCheckout, retestDependent, runDependent } from '../src/runner/dependent.js';
import type { SandboxRunner } from '../src/runner/docker.js';
import { readJson, writeJsonAtomic } from '../src/state/atomic.js';
import { openJobQueue } from '../src/state/job-queue.js';
import { RunLog } from '../src/state/run-log.js';
import { fixtureConfig } from './fixtures/crew.js';

const pass = { status: 'pass' as const, exitCode: 0, durationMs: 1, logTail: [] };

test('Tirion adapter reuses a worktree, snapshots staged source, and recovers the tested commit', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'blastradius-real-worktree-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = await fixtureConfig(dir);
  const runId = 'fix-adapter';
  const source = join(config.paths.stateDir, 'library', 'repo');
  await mkdir(source, { recursive: true });
  await git(source, 'init', '--quiet');
  await writeFile(join(source, 'index.js'), 'export const value = 1;\n');
  await git(source, 'add', '.');
  await git(source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'candidate');
  const sha = (await git(source, 'rev-parse', 'HEAD')).trim();
  const context = { config, runId, log: new RunLog(config.paths.runsDir, runId), queue: await openJobQueue(config.paths, runId), outputs: {} };
  const cluster = { cluster: 'fixture', signature: 'fixture', dependents: ['dep'], fastest: 'dep', failingTail: ['public input throws'],
    blame: 'library-regression' as const, confidence: 0.9, reproSnippet: 'require("fixture").parse("hello")', explanation: 'A benign input throws.' };
  const changes = { sha, subject: 'candidate' };
  const sandbox: SandboxRunner = {
    async run(request) {
      assert.equal(request.command, 'npm ci\nnpm test');
      assert.equal(await readFile(join(request.workspace, 'fixture.test.js'), 'utf8'), 'regression assertion');
      await assert.rejects(readFile(join(request.workspace, '.git'), 'utf8'), { code: 'ENOENT' });
      return pass;
    }, async removeVolume() {},
  };
  const culprit = await libraryPacker(config, runId, sandbox, (cwd, ...args) => args[0] === 'fetch' ? Promise.resolve('') : git(cwd, ...args)).details(changes);
  assert.deepEqual(culprit.changedFiles, ['index.js']);
  assert.ok(Date.parse(culprit.authorDate));
  const job: FixJob = { context, cluster, culprit, candidate: sha, branch: fixBranch(runId, cluster.cluster) };
  const pr = { number: 2, url: 'https://github.com/fixture/library/pull/2' };
  let executions = 0;
  let planCalls = 0;
  const worker = tirionWorker(job, {
    makeSandbox: () => sandbox,
    async retest(name, commit, step) {
      assert.equal(name, 'dep'); assert.match(step, /^fix-fixture-[12]-0-/);
      return commit === 'bad' ? { ...pass, status: 'fail', logTail: ['\u001b[31mError\u001b[39m: Invalid character in "#10"', 'Tests 12 failed'] } : pass;
    },
    async agent(role, _instructions, input) {
      assert.equal(role, 'fixer'); assert.match(input, /index\.js/); planCalls++;
      assert.match(input, /addEntity\(.{1,3}#10/, 'the plan must see how callers use the library');
      return 'Preserve the syntax and add a regression assertion.';
    },
    async execute(worktree, raw, prompt) {
      assert.match(prompt, /Preserve the syntax/);
      assert.match(prompt, /Do not commit, push/);
      executions++;
      await writeFile(join(worktree, 'fixture.test.js'), 'regression assertion');
      await writeFile(join(worktree, 'package-lock.json'), '{}');
      await writeJsonAtomic(raw, { session_id: 'sess_fixture', outcome: { status: 'completed', reason: null },
        exit_classification: 'success', usage: { session: { input_tokens: 34, ignored: 'private' } }, answer: 'not persisted' });
      return true;
    },
    makeFork: () => ({
      async publish(branch, commit, _title, body) {
        assert.equal(branch, job.branch); assert.notEqual(commit, sha); assert.match(body, /sess_fixture/); return pr;
      },
      async headAnalyzed(commit) { assert.notEqual(commit, sha); return true; }, async reopen() { /* fixture */ },
    }),
    async gate(options) { assert.equal(options.pr, pr.number); assert.equal(await options.headAnalyzed?.(), true); return emptyGate('passed'); },
  });
  const checkout = dependentCheckout(config, runId, 'dep');
  await mkdir(join(checkout, 'dist'), { recursive: true });
  await git(checkout, 'init', '--quiet');
  const use = `import { XMLParser } from "${config.target.npmName}";\nparser.addEntity("#10", "\\n");\n`;
  for (const file of ['parser.ts', 'dist/bundle.js']) await writeFile(join(checkout, file), use);
  await git(checkout, 'add', '.');
  await worker.prepare();
  await worker.prepare();
  assert.equal(await worker.head(), sha);
  const receipt = await worker.tirion(1, await worker.prompt(1, undefined));
  assert.equal(executions, 1);
  assert.equal(planCalls, 1);
  assert.deepEqual(receipt, { session_id: 'sess_fixture', outcome: 'completed', exit_classification: 'success', usage: { 'session.input_tokens': 34 } });
  assert.deepEqual(await readJson(artifact(context, 'fixer', 'fixture-attempt1.json')), receipt);
  assert.deepEqual(await worker.tests(1), { passed: true, feedback: '' });
  const committed = await worker.commit(sha);
  assert.ok(committed);
  assert.equal(await worker.commit(sha), committed);
  assert.equal(await worker.commit(committed), null);
  assert.deepEqual(await worker.prove(committed, 1), { passed: true, feedback: '' });
  const rejected = await worker.prove('bad', 2);
  assert.equal(rejected.passed, false);
  assert.match(rejected.feedback, /^dep still fails with this fix\.\nError: Invalid character in "#10"/);
  assert.deepEqual(await worker.publish(committed, receipt), pr);
  assert.equal((await worker.gate(pr, committed, 1000)).gate, 'passed');
  assert.equal(tirionReceipt({ answer: 'invalid' }), undefined);
});

test('retest injects into the matrix install; if pruned, recreates it at the exact matrix SHA', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'blastradius-retest-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = await fixtureConfig(dir);
  const tarball = join(dir, 'library.tgz');
  await writeFile(tarball, 'fixture');
  const runId = 'reuse';
  const dependent = { npmName: 'dep', repoUrl: 'https://github.com/fixture/dep' };
  const fetches: string[] = [];
  const seen: string[] = [];
  let available = true;
  const sandbox: SandboxRunner = {
    async hasVolume() { return available; },
    async run({ logPath }) { seen.push(logPath.split(/[\\/]/).at(-1) ?? ''); return pass; },
    async removeVolume() { assert.fail('eligible installs must be retained'); },
  };
  const options = { config, runId, dependent, sandbox, async runGit(_cwd: string, ...args: string[]) {
    if (args[0] === 'fetch') fetches.push(args.at(-1) ?? '');
    return 'pinned-sha';
  } };
  const log = new RunLog(config.paths.runsDir, runId);
  const result = await runDependent({ ...options, retainInstall: true, log, tarballs: { baseline: tarball, candidate: tarball } });
  assert.equal(result.verdict, 'compatible');
  assert.equal(result.commit, 'pinned-sha');
  seen.length = 0;
  const request = { ...options, tarball, commit: 'pinned-sha', step: 'verify-fixture' };
  assert.equal((await retestDependent(request)).status, 'pass');
  assert.deepEqual(seen, ['inject-verify-fixture.log', 'verify-fixture.log']);
  available = false;
  assert.equal((await retestDependent(request)).status, 'pass');
  assert.deepEqual(fetches, ['HEAD', 'pinned-sha']);
  assert.equal(seen.filter((name) => name === 'install.log').length, 1);
});
