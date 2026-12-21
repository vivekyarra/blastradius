import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const cwd = fileURLToPath(new URL('../../', import.meta.url));

function run(...args: string[]) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd,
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
    assert.equal(stderr, '');
  }
});

test('validates the backtest config using the default or an explicit path', () => {
  for (const path of [[], ['blastradius.config.json']]) {
    const { status, stdout, stderr } = run('validate-config', ...path);
    assert.equal(status, 0);
    assert.match(stdout, /^Valid config: fast-xml-parser \(v5\.6\.0 -> v5\.7\.0\), 0 dependents\s*$/);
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
  for (const args of [['run'], ['--unknown'], ['validate-config', 'first.json', 'extra']]) {
    const { status, stdout, stderr } = run(...args);
    assert.equal(status, 1);
    assert.equal(stdout, '');
    assert.match(stderr, /Usage: blastradius|Unknown option/);
  }
});
