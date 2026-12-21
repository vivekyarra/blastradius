import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCrew } from '../src/crew/pipeline.js';
import { isMissingFile, writeJsonAtomic } from '../src/state/atomic.js';
import { readRunLog } from '../src/state/run-log.js';
import { fixtureConfig, fixtureHandlers, leaseVisibilityMs, runId } from './fixtures/crew.js';

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'blastradius-crew-'));
  t.after(() => rm(dir, { recursive: true }));
  const config = await fixtureConfig(dir);
  return { dir, config, runId, handlers: fixtureHandlers(dir) };
}

async function effects(dir: string): Promise<string[]> {
  try {
    const text = await readFile(join(dir, 'effects.txt'), 'utf8');
    return text.split('\n').slice(0, -1);
  } catch (error) {
    if (!isMissingFile(error)) throw error;
    return [];
  }
}

const finalOutput = 'scout:matrix:judge:bisect:fix:verify:report';

test('pull the plug: a new process keeps completed phases and jobs and reclaims the interrupted lease', { timeout: 25_000 }, async (t) => {
  const options = await setup(t);
  const { dir, config } = options;
  const fixture = fileURLToPath(new URL('./fixtures/crew-child.js', import.meta.url));
  const child = spawn(process.execPath, [fixture, dir], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  const exited = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  try {
    const deadline = Date.now() + 18_000;
    while (!(await effects(dir)).includes('job-3')) {
      assert.ok(child.exitCode === null && Date.now() < deadline, `Child did not start job 3: ${stderr}`);
      await delay(20);
    }
    assert.deepEqual(await effects(dir), ['scout', 'job-1', 'job-2', 'job-3']);
    assert.ok(child.kill('SIGKILL'));
  } finally {
    if (!child.killed) child.kill('SIGKILL');
    await exited;
  }

  const before = readRunLog(config.paths.runsDir, runId);
  const result = await runCrew({ ...options, queueOptions: { now: () => 0, leaseVisibilityMs } });
  assert.equal(result.output, finalOutput);
  assert.deepEqual((await effects(dir)).slice(4).sort(), ['job-3', 'job-4', 'job-5', 'judge', 'bisect', 'fix', 'verify', 'report'].sort());
  const log = readRunLog(config.paths.runsDir, runId);
  assert.deepEqual(log.slice(0, before.length), before);
  assert.deepEqual(log.map(({ seq }) => seq), log.map((_, i) => i + 1));
  assert.equal(log.at(before.length)?.event, 'run.resumed');
  assert.equal(log.at(before.length)?.detail, 'from phase matrix');
  assert.equal(log.at(-1)?.event, 'run.finished');
  assert.deepEqual(log.filter(({ event }) => event === 'finished').map(({ phase }) => phase), finalOutput.split(':'));
});

test('recovers phase outputs even when the phase finished ahead of the workflow checkpoint', async (t) => {
  const options = await setup(t);
  const result = await runCrew(options);
  const checkpoint = result.checkpoints.find(({ nextNodeIds }) => nextNodeIds.includes('scout'));
  assert.ok(checkpoint);
  await writeJsonAtomic(join(options.config.paths.stateDir, runId, 'checkpoint.json'), checkpoint);
  const before = await effects(options.dir);
  assert.equal((await runCrew(options)).output, finalOutput);
  assert.equal((await runCrew(options)).output, finalOutput);
  assert.deepEqual(await effects(options.dir), before);
  const log = readRunLog(options.config.paths.runsDir, runId);
  assert.equal(log.filter(({ event }) => event === 'run.finished').length, 1);
});

test('a failed handler stops later phases and resumes from the failure', async (t) => {
  const options = await setup(t);
  const scout = async () => { throw new Error('scout unavailable'); };
  await assert.rejects(runCrew({ ...options, handlers: { ...options.handlers, scout } }), /scout unavailable/);
  assert.deepEqual(await effects(options.dir), []);
  assert.equal((await runCrew(options)).output, finalOutput);
});
