import assert from 'node:assert/strict';
import type { Config } from '../src/config.js';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { RunLog } from '../src/state/run-log.js';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const cwd = fileURLToPath(new URL('../../', import.meta.url));

function run(...args: string[]) {
  return runFrom(cwd, ...args);
}

function runFrom(directory: string, ...args: string[]) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd: directory,
    encoding: 'utf8',
    env: { ...process.env, SONAR_TOKEN: 'do-not-print-this-token' },
  });
  if (result.error) throw result.error;
  return result;
}

test('prints help and exits 0 with --help or no command', () => {
  for (const args of [['--help'], []]) {
    const { status, stdout, stderr } = run(...args);
    assert.equal(status, 0);
    assert.match(stdout, /Usage: blastradius validate-config \[path\]/);
    assert.match(stdout, /blastradius cleanup <runId>/);
    assert.equal(stderr, '');
  }
});

test('validates the backtest config using the default or an explicit path', () => {
  for (const path of [[], ['blastradius.config.json']]) {
    const { status, stdout, stderr } = run('validate-config', ...path);
    assert.equal(status, 0);
    assert.match(stdout, /^Valid config: fast-xml-parser \(v5\.6\.0 -> v5\.7\.0\), 1 dependents\s*$/);
    assert.equal(stderr, '');
  }
});

test('prints config errors and exits 1 for invalid or missing files', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'blastradius-cli-'));
  t.after(() => rm(dir, { recursive: true }));
  const path = join(dir, 'invalid.json');
  await writeFile(path, '{}');
  const invalid = run('validate-config', path);
  assert.equal(invalid.status, 1);
  assert.equal(invalid.stdout, '');
  assert.match(invalid.stderr, /Invalid config/);
  assert.match(invalid.stderr, /\btarget:/);
  assert.match(invalid.stderr, /\brunner:/);

  const missing = run('validate-config', join(dir, 'missing.json'));
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout, '');
  assert.match(missing.stderr, /ENOENT/);
});

test('rejects unknown commands, flags and extra positional arguments', () => {
  for (const args of [['run'], ['--unknown'], ['validate-config', 'first.json', 'extra'], ['validate-config', '--follow'], ['log'],
    ['scout'], ['scout', '--limit', '0'], ['scout', '--limit', 'not-a-number'], ['log', 'demo', '--limit', '2'],
    ['cleanup'], ['cleanup', 'demo', 'extra'], ['cleanup', 'demo', '--follow'], ['cleanup', 'demo', '--limit', '1']]) {
    const { status, stdout, stderr } = run(...args);
    assert.equal(status, 1);
    assert.equal(stdout, '');
    assert.match(stderr, /Usage: blastradius|Unknown option/);
  }
});

test('cleanup validates the run ID before reaching Docker', () => {
  const { status, stdout, stderr } = run('cleanup', '../outside');
  assert.equal(status, 1);
  assert.equal(stdout, '');
  assert.match(stderr, /Invalid run ID/);
});

test('prints and follows the configured run log', { timeout: 10_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'blastradius-cli-log-'));
  t.after(() => rm(dir, { recursive: true }));
  const config = JSON.parse(await readFile(join(cwd, 'blastradius.config.json'), 'utf8')) as object;
  const runsDir = join(dir, 'custom-runs');
  await writeFile(join(dir, 'blastradius.config.json'), JSON.stringify({ ...config, paths: { runsDir, stateDir: 'state' } }));
  const log = new RunLog(runsDir, 'demo');
  log.append({ agent: 'crew', phase: 'run', event: 'run.started' });
  const { status, stdout, stderr } = runFrom(dir, 'log', 'demo');
  assert.equal(status, 0);
  assert.equal(stderr, '');
  assert.match(stdout, /^\d{2}:\d{2}:\d{2}  crew  run  run.started\r?\n$/);
  assert.equal(runFrom(dir, 'log', 'missing').stdout, '');
  assert.match(runFrom(dir, 'timeline', 'demo').stdout, /^Total time +0 h 0 min$/m);
  assert.match(runFrom(dir, 'log', '../outside').stderr, /Invalid run ID/);

  const child = spawn(process.execPath, [cli, 'log', 'demo', '--follow'], { cwd: dir, stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = once(child, 'close');
  const stop = () => child.kill('SIGKILL');
  t.signal.addEventListener('abort', stop, { once: true });
  let output = '';
  let appended = false;
  try {
    for await (const chunk of child.stdout.setEncoding('utf8')) {
      output += chunk;
      if (!appended && output.includes('run.started')) {
        log.append({ agent: 'crew', phase: 'run', event: 'run.finished' });
        appended = true;
      }
      if (output.includes('run.finished')) break;
    }
    assert.match(output, /^\d{2}:\d{2}:\d{2}  crew  run  run.started\r?\n\d{2}:\d{2}:\d{2}  crew  run  run.finished\r?\n$/);
  } finally {
    stop();
    await exited;
    t.signal.removeEventListener('abort', stop);
  }
});

test('night, status and report accept a custom config and a targets-only plan', { timeout: 90_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'blastradius-cli-night-'));
  t.after(() => rm(dir, { recursive: true }));
  const config = JSON.parse(await readFile(join(cwd, 'blastradius.config.json'), 'utf8')) as Config;
  await writeFile(join(dir, 'custom.json'), JSON.stringify({ ...config, target: undefined,
    targets: [{ ...config.target, candidateRef: 'HEAD' }], dependents: [], paths: { runsDir: 'out', stateDir: 'state' } }));
  const options = ['--config', 'custom.json'];
  const night = runFrom(dir, 'night', '--run-id', 'demo', '--hours', '1', ...options);
  assert.equal(night.status, 0, night.stderr);
  assert.match(night.stdout, /demo-target-1: v5\.6\.0 → HEAD/);
  const status = runFrom(dir, 'status', 'demo', ...options);
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /demo-target-1: phase complete\r?\nQueue: queued=0 leased=0 done=0 failed=0 dead=0/);
  await rm(join(dir, 'out', 'demo-target-1', 'morning-report.html'));
  const report = runFrom(dir, 'report', 'demo', ...options);
  assert.equal(report.status, 0, report.stderr);
  assert.match(report.stdout, /No dependent breaks confirmed for HEAD/);
  assert.match(await readFile(join(dir, 'out', 'demo-target-1', 'morning-report.html'), 'utf8'), /^<!doctype html>/);
});
