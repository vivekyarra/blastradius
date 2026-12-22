import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { preflight } from '../src/crew/preflight.js';
import { fixtureConfig } from './fixtures/crew.js';

test('preflight tries every dependent of every comparison on its baseline and names the problems', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'blastradius-preflight-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = await fixtureConfig(dir);
  config.dependents = ['good', 'bad', 'private'].map((npmName) => ({ npmName, repoUrl: `https://github.com/fixture/${npmName}`, ...(npmName === 'private' ? { skip: 'private' } : {}) }));
  config.targets = [{ ...config.target, baselineRef: 'v1', dependentRefs: { good: 'then' } }, { ...config.target, baselineRef: 'v2' }];
  const tried: string[] = [];
  const lines: string[] = [];
  const pruned: string[] = [];
  const report = await preflight(config, 'check', {
    async pack(_config, _runId, ref) { return `${ref}.tgz`; },
    async run({ dependent, tarballs }) {
      assert.equal(tarballs.baseline, tarballs.candidate);
      tried.push(`${dependent.npmName}@${dependent.ref ?? 'HEAD'} ${tarballs.baseline}`);
      const failed = dependent.npmName === 'bad';
      return { npmName: dependent.npmName, commit: 'c', baseline: [], candidate: [], verdict: failed ? 'install-failed' : 'compatible', ...(failed ? { error: 'install: fail\nlong log' } : {}) };
    },
    async prune(id) { pruned.push(id); },
    print(line) { lines.push(line); },
  });
  assert.deepEqual([...tried].sort((a, b) => a.localeCompare(b)), ['bad@HEAD v1.tgz', 'bad@HEAD v2.tgz', 'good@HEAD v2.tgz', 'good@then v1.tgz']);
  assert.deepEqual(pruned, ['check-1', 'check-2']);
  assert.ok(lines.includes('PROBLEM bad: install-failed (install: fail)'));
  assert.ok(lines.some((line) => line.endsWith('1 of 2 ready')));
  assert.equal(report.get('check-1')?.filter(({ ready }) => !ready).length, 1);
});
