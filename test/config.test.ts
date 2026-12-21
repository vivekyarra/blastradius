import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { loadConfig } from '../src/config.js';

const validFile = {
  target: {
    npmName: 'fast-xml-parser',
    repoUrl: 'https://github.com/NaturalIntelligence/fast-xml-parser',
    baselineRef: 'v5.6.0',
    candidateRef: 'v5.7.0',
  },
  dependents: [{
    npmName: '@aws-sdk/xml-builder',
    repoUrl: 'https://github.com/aws/aws-sdk-js-v3',
    subdirectory: 'packages/xml-builder',
    testCommand: 'npm test',
    skip: 'Fixture only',
  }],
  runner: { parallelism: 2, testTimeoutSeconds: 300, flakeReruns: 0 },
  paths: { runsDir: 'runs/', stateDir: '.blastradius/state' },
  sonar: { organization: 'vivekyarra', projectKey: 'vivekyarra_blastradius' },
};

async function writeConfig(t: TestContext, text: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'blastradius-config-'));
  t.after(() => rm(dir, { recursive: true }));
  const path = join(dir, 'config.json');
  await writeFile(path, text);
  return path;
}

function reportsFields(fields: string[]) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof Error);
    const lines = error.message.split('\n');
    for (const field of fields) {
      assert.ok(lines.some((line) => line.startsWith(`${field}:`)), `Missing ${field}: ${error.message}`);
    }
    return true;
  };
}

test('loads valid configuration and takes the Sonar token from the environment', async (t) => {
  const priorToken = process.env.SONAR_TOKEN;
  t.after(() => {
    if (priorToken === undefined) delete process.env.SONAR_TOKEN;
    else process.env.SONAR_TOKEN = priorToken;
  });
  const path = await writeConfig(t, JSON.stringify(validFile));
  delete process.env.SONAR_TOKEN;
  const withDefault = { ...validFile, runner: { ...validFile.runner, buildTimeoutSeconds: 900 } };
  assert.deepEqual(await loadConfig(path), { ...withDefault, sonar: { ...validFile.sonar, token: undefined } });
  process.env.SONAR_TOKEN = 'env-only-fixture';
  assert.deepEqual(await loadConfig(path), { ...withDefault, sonar: { ...validFile.sonar, token: 'env-only-fixture' } });
});

test('accepts a dependent without optional fields', async (t) => {
  const dependents = [{ npmName: '@aws-sdk/xml-builder', repoUrl: 'https://github.com/aws/aws-sdk-js-v3' }];
  const path = await writeConfig(t, JSON.stringify({ ...validFile, dependents }));
  assert.deepEqual((await loadConfig(path)).dependents, dependents);
});

test('accepts Docker and sparse setup options, but rejects unsafe or missing sparse paths', async (t) => {
  const entry = { ...validFile.dependents[0], ref: 'v1.2.3', sparse: true, setup: ['node setup.cjs'] };
  const runner = { ...validFile.runner, dockerImage: 'node:22-bookworm', buildTimeoutSeconds: 600 };
  const path = await writeConfig(t, JSON.stringify({ ...validFile, runner, dependents: [entry] }));
  assert.deepEqual((await loadConfig(path)).dependents, [entry]);
  assert.deepEqual((await loadConfig(path)).runner, runner);
  for (const subdirectory of [undefined, '../outside', 'C:\\outside', '/outside']) {
    const invalid = await writeConfig(t, JSON.stringify({ ...validFile, dependents: [{ ...entry, subdirectory }] }));
    await assert.rejects(loadConfig(invalid), reportsFields(['dependents.0.subdirectory']));
  }
});

test('reports all invalid nested fields in one error', async (t) => {
  const path = await writeConfig(t, JSON.stringify({
    target: { npmName: 'not a package', repoUrl: 'invalid', baselineRef: ' ', candidateRef: null },
    dependents: [{ npmName: '@scope/', repoUrl: 'file:///etc', subdirectory: '', testCommand: [], skip: true }],
    runner: { parallelism: 0, testTimeoutSeconds: 0.5, buildTimeoutSeconds: 0, flakeReruns: -1 },
    paths: { runsDir: '', stateDir: 4 },
    sonar: { organization: '', projectKey: false },
  }));
  await assert.rejects(loadConfig(path), reportsFields([
    'target.npmName', 'target.repoUrl', 'target.baselineRef', 'target.candidateRef',
    'dependents.0.npmName', 'dependents.0.repoUrl', 'dependents.0.subdirectory',
    'dependents.0.testCommand', 'dependents.0.skip', 'runner.parallelism',
    'runner.testTimeoutSeconds', 'runner.buildTimeoutSeconds', 'runner.flakeReruns', 'paths.runsDir', 'paths.stateDir',
    'sonar.organization', 'sonar.projectKey',
  ]));
});

test('reports missing sections and a dependent list of the wrong type', async (t) => {
  const path = await writeConfig(t, '{"dependents":{}}');
  await assert.rejects(loadConfig(path), reportsFields(['target', 'dependents', 'runner', 'paths', 'sonar']));
});

test('rejects a non-object JSON root', async (t) => {
  await assert.rejects(loadConfig(await writeConfig(t, 'null')), reportsFields(['(root)']));
});

test('rejects secrets in config without echoing their values', async (t) => {
  const secret = 'secret-file-value';
  const path = await writeConfig(t, JSON.stringify({
    ...validFile,
    sonar: { ...validFile.sonar, token: secret, SONAR_TOKEN: secret },
    GITHUB_TOKEN: secret,
  }));
  await assert.rejects(loadConfig(path), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.ok(!error.message.includes(secret));
    return reportsFields(['sonar.token', 'sonar.SONAR_TOKEN', 'GITHUB_TOKEN'])(error);
  });
});

test('rejects malformed JSON without echoing its contents', async (t) => {
  const path = await writeConfig(t, 'private-config-contents');
  await assert.rejects(loadConfig(path), { message: `Invalid JSON in ${path}` });
});
