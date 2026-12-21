import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Git } from '../src/library/git.js';
import { libraryPacker, parseCommitList } from '../src/library/packer.js';
import type { SandboxRunner } from '../src/runner/docker.js';
import { fixtureConfig } from './fixtures/crew.js';

const first = '1'.repeat(40);
const second = '2'.repeat(40);

test('packer clones once, bundles the checkout, then reuses its tarball after restart', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'blastradius-pack-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = await fixtureConfig(root);
  const gitCalls: string[][] = [];
  const volumes: string[] = [];
  const removed: string[] = [];
  config.runner.buildTimeoutSeconds = 777;
  let bundles = 0;
  let fail = false;
  let current = first;
  const git: Git = async (_cwd, ...args) => {
    gitCalls.push(args);
    if (args[0] === 'rev-parse') return `${current}\n`;
    if (args[0] === 'clone') {
      const path = args.at(-1);
      assert.ok(path);
      await mkdir(path);
    }
    if (args[0] === 'worktree' && args[1] === 'add') {
      const checkout = args[3];
      assert.ok(checkout);
      await mkdir(checkout);
      const manifest = current === first ? { scripts: { bundle: 'webpack' } } : {};
      await writeFile(join(checkout, 'package.json'), JSON.stringify(manifest));
      if (current === first) await writeFile(join(checkout, 'package-lock.json'), '{}');
    }
    if (args[0] === 'show') return JSON.stringify({ version: '5.6.0', scripts: { bundle: 'webpack' } });
    return '';
  };
  const sandbox: SandboxRunner = { async run({ command, workspace, cwd, volume, timeoutSeconds }) {
    assert.equal(cwd, 'checkout');
    assert.ok(volume);
    volumes.push(volume);
    assert.equal(timeoutSeconds, 777);
    const pack = 'npm pack --pack-destination "$BLASTRADIUS_HOST"';
    assert.equal(command, current === first
      ? `npm ci --ignore-scripts\nnpm run bundle\n${pack}`
      : `npm install --ignore-scripts\n${pack}`);
    if (fail) return { status: 'timeout', durationMs: 1, exitCode: null, logTail: [] };
    bundles++;
    await writeFile(join(workspace, 'fixture.tgz'), 'packed');
    return { status: 'pass', durationMs: 1, exitCode: 0, logTail: [] };
  }, async removeVolume(name) { removed.push(name); } };
  const packer = libraryPacker(config, 'first', sandbox, git);
  const [built, same] = await Promise.all([packer.packAt('baseline'), packer.packAt('baseline')]);
  assert.deepEqual(same, built);
  assert.equal(built.builtBundle, true);
  assert.equal(await readFile(built.tarball, 'utf8'), 'packed');
  assert.equal(await readFile(built.tarball.replace(/\.tgz$/, '.json'), 'utf8'), `${JSON.stringify({ ref: 'baseline', sha: first, builtBundle: true })}\n`);
  const restarted = libraryPacker(config, 'restart', sandbox, git);
  assert.deepEqual(await restarted.packAt('baseline'), built);
  assert.equal(await restarted.versionAt('baseline'), '5.6.0');
  assert.equal(bundles, 1);
  assert.equal(gitCalls.filter(([verb]) => verb === 'clone').length, 1);
  assert.equal(gitCalls.filter(([verb]) => verb === 'fetch').length, 1);
  current = second;
  fail = true;
  await assert.rejects(restarted.packAt('candidate'), /Packing candidate .*: timeout/);
  assert.deepEqual(removed, volumes);
  assert.equal(removed.length, 2);
  fail = false;
  assert.equal((await restarted.packAt('candidate')).builtBundle, false);
  assert.equal(bundles, 2);
  assert.equal(new Set(volumes).size, 3);
  assert.match(volumes[0] ?? '', /^blastradius-first-[a-f0-9]+$/);
  assert.ok(volumes.slice(1).every((volume) => /^blastradius-restart-[a-f0-9]+$/.test(volume)));
  assert.deepEqual(removed, volumes);
});

test('commitsBetween asks Git for ordered first-parent commits and preserves subjects', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'blastradius-commits-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = await fixtureConfig(root);
  const git: Git = async (_cwd, ...args) => {
    if (args[0] === 'clone') {
      const path = args.at(-1);
      assert.ok(path);
      await mkdir(path);
      return '';
    }
    if (args[0] === 'rev-parse') return args.at(-1) === 'old^{commit}' ? first : second;
    assert.deepEqual(args, ['rev-list', '--reverse', '--first-parent', '--format=%H%x00%s', '--no-commit-header', `${first}..${second}`]);
    return `${first}\0feat: tabs\tand spaces\r\n${second}\0\n`;
  };
  const sandbox: SandboxRunner = { async run() { assert.fail('unexpected pack'); }, async removeVolume() { assert.fail('unexpected removal'); } };
  assert.deepEqual(await libraryPacker(config, 'commits', sandbox, git).commitsBetween('old', 'new'), [
    { sha: first, subject: 'feat: tabs\tand spaces' }, { sha: second, subject: '' },
  ]);
  assert.deepEqual(parseCommitList(''), []);
  assert.throws(() => parseCommitList('invalid'), /Invalid git rev-list/);
});
