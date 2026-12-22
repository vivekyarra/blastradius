import assert from 'node:assert/strict';
import { test } from 'node:test';
import { waitForGate } from '../src/crew/gatekeeper.js';
import { githubFork } from '../src/crew/github-fork.js';

const project = 'fixture_lib';
const condition = { metricKey: 'new_coverage', status: 'ERROR', actualValue: '72', errorThreshold: '80' };
const issue = { rule: 'js:1', message: 'Test feedback', component: `${project}:src/index.js`, line: 2 };

test('Gate polls pending, reads conditions/PR issues and paginates', async () => {
  for (const status of ['OK', 'ERROR']) {
    let now = 0;
    let reads = 0;
    const result = await waitForGate({ project, pr: 7, token: 'fixture-token', intervalMs: 30, now: () => now,
      async sleep(ms) { assert.equal(ms, 30); now += ms; },
      async fetch(input, init) {
        const url = new URL(String(input));
        assert.equal(url.hostname, 'sonarcloud.io');
        assert.equal(url.searchParams.get('pullRequest'), '7');
        assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture-token');
        if (url.pathname.endsWith('project_status')) {
          assert.equal(url.searchParams.get('projectKey'), project);
          if (++reads === 1) return new Response(null, { status: 404 });
          return Response.json({ projectStatus: { status, conditions: [condition] } });
        }
        assert.equal(url.searchParams.get('componentKeys'), project);
        assert.equal(url.searchParams.get('resolved'), 'false');
        const issues = url.searchParams.get('p') === '1' ? [issue] : [{ ...issue, component: 'different', line: undefined }];
        return Response.json({ paging: { total: 2 }, issues });
      },
    });
    assert.equal(result.gate, status === 'OK' ? 'passed' : 'failed');
    assert.deepEqual(result.conditions, [condition]);
    assert.equal(result.issueCount, 2);
    assert.deepEqual(result.issues, [{ rule: 'js:1', message: 'Test feedback', file: 'src/index.js', line: 2 },
      { rule: 'js:1', message: 'Test feedback', file: 'different', line: null }]);
    assert.equal(now, 30);
  }
});

test('Gate rejects stale or unpinned analyses, waits only until deadline and skips with no token', async () => {
  const settings = { project, pr: 9, timeoutMs: 70, intervalMs: 30 };
  assert.equal((await waitForGate({ ...settings, fetch: async () => assert.fail('network') })).gate, 'unverified');
  let now = 0;
  let requests = 0;
  const result = await waitForGate({ ...settings, token: 'fixture', notBefore: 1, now: () => now,
    async sleep(ms) { now += ms; }, async headAnalyzed() { return false; },
    async fetch(url) {
      assert.match(String(url), /project_pull_requests\/list/);
      if (++requests === 2) throw new Error('transient failure');
      return Response.json({ pullRequests: [{ key: '9', analysisDate: new Date(requests < 3 ? 0 : 2).toISOString() }] });
    },
  });
  assert.equal(requests, 3);
  assert.equal(now, 70);
  assert.equal(result.gate, 'timeout');
});

test('GitHub fork uses an ephemeral credential, reuses its PR and looks for the exact Sonar check', async () => {
  const pr = { number: 8, url: 'https://github.com/fixture/project/pull/8' };
  const branch = 'blastradius/fix-abc-123';
  let open = false;
  let pushes = 0;
  assert.throws(() => githubFork('https://example.org/org/project', 'fixture'), /GitHub HTTPS/);
  const fork = githubFork('https://github.com/fixture/project.git', 'fixture', async (program, args, cwd, env) => {
    assert.equal(cwd, 'fixture');
    if (program === 'git') {
      assert.ok(args.includes(`commit:refs/heads/${branch}`));
      assert.ok(args.includes('fork'));
      assert.ok(!args.join(' ').includes('fixture-token'));
      assert.equal(env?.GIT_CONFIG_VALUE_1, `Authorization: Basic ${Buffer.from('x-access-token:fixture-token').toString('base64')}`);
      pushes++;
      return '';
    }
    if (args[0] === 'auth') return 'fixture-token';
    if (args[0] === 'api') {
      assert.match(args[1] ?? '', /fixture\/project\/commits\/commit\/check-runs/);
      // The app slug and check name GitHub reports for SonarQube Cloud today.
      return JSON.stringify({ check_runs: [{ name: 'SonarCloud Code Analysis', status: 'completed', app: { slug: 'sonarqubecloud' } }] });
    }
    assert.ok(args.includes('fixture/project'));
    if (args[0] === 'repo') return 'main';
    if (args[1] === 'create') {
      assert.ok(args.includes('main') && args.includes(branch));
      assert.equal(open, false);
      open = true;
    }
    return JSON.stringify(open ? [pr] : []);
  });
  assert.deepEqual(await fork.publish(branch, 'commit', 'title', 'body'), pr);
  assert.deepEqual(await fork.publish(branch, 'commit', 'title', 'body'), pr);
  assert.equal(pushes, 2);
  assert.equal(await fork.headAnalyzed('commit'), true);
});

test('Gate asks for a missing analysis once, and a failed request does not end the wait', async () => {
  for (const works of [true, false]) {
    let now = 0;
    let nudges = 0;
    const result = await waitForGate({ project, pr: 5, token: 'fixture', timeoutMs: 100, intervalMs: 10, nudgeAfterMs: 30, notBefore: 1, now: () => now,
      async sleep(ms) { now += ms; },
      async nudge() { nudges++; if (!works) throw new Error('offline'); },
      async fetch(input) {
        const { pathname } = new URL(String(input));
        if (pathname.endsWith('list')) return Response.json({ pullRequests: works && nudges ? [{ key: '5', analysisDate: new Date(1_000).toISOString() }] : [] });
        if (pathname.endsWith('project_status')) return Response.json({ projectStatus: { status: 'OK', conditions: [] } });
        return Response.json({ paging: { total: 0 }, issues: [] });
      },
    });
    assert.equal(nudges, 1);
    assert.equal(result.gate, works ? 'passed' : 'timeout');
  }
});
