import assert from 'node:assert/strict';
import childProcess, { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { writeSync } from 'node:fs';
import filesystem, { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { git } from '../src/library/git.js';
import { libraryPacker } from '../src/library/packer.js';
import { BUILD_FAILED_EXIT, NOT_A_DEPENDENT_EXIT, classifyVerdict, installCommand, networkSuspect, replayedFromCache, retestDependent, runDependent, testCommandFor, type Verdict } from '../src/runner/dependent.js';
import { createDockerCommand, dockerSandbox, pruneRunVolumes, resolveDockerExecutable, type SandboxResult } from '../src/runner/docker.js';
import { findInstalledCopies, injectPackage } from '../src/runner/injector.js';
import { readRunLog, RunLog } from '../src/state/run-log.js';
import { fixtureConfig } from './fixtures/crew.js';

async function temp(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'blastradius-runner-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const sandboxEnv = ['CI=true', 'COREPACK_ENABLE_DOWNLOAD_PROMPT=0', 'COREPACK_ENABLE_STRICT=0', 'npm_config_fetch_retries=5',
  'npm_config_fetch_retry_mintimeout=20000', 'npm_config_fetch_retry_maxtimeout=120000', 'npm_config_update_notifier=false',
  'npm_config_fund=false', 'npm_config_audit=false',
  'pnpm_config_dangerously_allow_all_builds=true', 'npm_config_dangerously_allow_all_builds=true',
  'TURBO_FORCE=true', 'WIREIT_CACHE=none', 'NX_SKIP_NX_CACHE=true', 'NX_DAEMON=false'].flatMap((pair) => ['--env', pair]);
const shims = 'if command -v corepack >/dev/null; then mkdir -p /tmp/br-bin && corepack enable --install-directory /tmp/br-bin >/dev/null 2>&1 || true; fi; export PATH="/tmp/br-bin:$PATH"';
const cacheEnv = ['npm_config_cache=/cache/npm', 'npm_config_store_dir=/cache/pnpm', 'pnpm_config_store_dir=/cache/pnpm', 'YARN_CACHE_FOLDER=/cache/yarn',
  'YARN_GLOBAL_FOLDER=/cache/yarn-berry', 'BUN_INSTALL_CACHE_DIR=/cache/bun', 'PLAYWRIGHT_BROWSERS_PATH=/cache/playwright', 'COREPACK_HOME=/cache/corepack'].flatMap((pair) => ['--env', pair]);
const pass: SandboxResult = { status: 'pass', exitCode: 0, durationMs: 5, logTail: ['fixture test'] };

test('verdict classification excludes broken baselines and checks every rerun', () => {
  const cases: [SandboxResult['status'][], SandboxResult['status'][], Verdict][] = [
    [['pass'], ['pass'], 'compatible'], [['pass', 'pass'], ['fail', 'fail'], 'newly-broken'],
    [['fail', 'fail'], ['fail'], 'baseline-broken'], [['fail', 'fail'], ['pass'], 'baseline-broken'], [['fail', 'pass'], ['pass'], 'flaky'],
    [['pass', 'fail'], ['fail', 'fail'], 'flaky'], [['pass', 'fail', 'pass'], ['fail', 'fail', 'fail'], 'newly-broken'],
    [['pass', 'fail', 'fail'], ['fail', 'fail', 'fail'], 'flaky'], [['pass', 'fail', 'pass'], ['fail', 'pass', 'fail'], 'flaky'], [['pass', 'pass'], ['fail', 'pass'], 'flaky'],
    [['pass'], ['timeout'], 'timeout'], [['timeout'], [], 'timeout'], [['infra-error'], ['pass'], 'infra-error'],
    [['pass'], [], 'infra-error'], [[], ['fail'], 'infra-error'],
  ];
  for (const [baseline, candidate, expected] of cases) assert.equal(classifyVerdict(baseline, candidate), expected);
});

test('injector swaps every nested and pnpm copy, without following external links or counting aliases twice', async (t) => {
  const root = await temp(t);
  const workspace = join(root, 'repo');
  const store = join(workspace, 'node_modules', '.pnpm', 'lib@1.0.0', 'node_modules', '@scope', 'lib');
  const original = join(workspace, 'node_modules', 'one', 'node_modules', '@scope', 'lib');
  const nested = join(original, 'node_modules', '@scope', 'lib');
  const sibling = join(workspace, 'node_modules', 'two', 'node_modules', '@scope', 'lib');
  const alias = join(workspace, 'node_modules', '@scope', 'lib');
  const external = join(root, 'outside');
  const gitCopy = join(workspace, '.git', 'node_modules', '@scope', 'lib');
  const managerFile = join(original, 'node_modules', '.manager-owned');
  const expected = [nested, original, sibling, store];
  for (const copy of [...expected, external, gitCopy]) {
    await mkdir(copy, { recursive: true });
    await writeFile(join(copy, 'stale.js'), 'stale');
  }
  await writeFile(managerFile, 'keep until npm reconciles');
  // Windows test environments do not always grant permission to create reparse points.
  if (process.platform !== 'win32') {
    await mkdir(join(alias, '..'), { recursive: true });
    await symlink(store, alias, 'dir');
    await symlink(external, join(workspace, 'node_modules', 'external'), 'dir');
    await symlink(join(root, 'missing'), join(workspace, 'node_modules', 'dangling'), 'dir');
  }
  assert.deepEqual(new Set(await findInstalledCopies(workspace, '@scope/lib')), new Set(expected));
  const actual: string[] = [];
  await injectPackage(workspace, '@scope/lib', '/work/fixture.tgz', async (path, program, args) => {
    if (program === 'tar') {
      assert.deepEqual(args, ['-xzf', '/work/fixture.tgz', '--strip-components=1', '--no-same-owner']);
      await assert.rejects(readFile(join(path, 'stale.js')), { code: 'ENOENT' });
      if (path === original) assert.equal(await readFile(managerFile, 'utf8'), 'keep until npm reconciles');
      await writeFile(join(path, 'package.json'), '{}');
    } else {
      assert.deepEqual(args, ['install', '--omit=dev', '--ignore-scripts', '--no-package-lock', '--prefer-offline', '--no-audit', '--no-fund']);
      assert.equal(await readFile(join(path, 'package.json'), 'utf8'), '{}');
      actual.push(path);
    }
  });
  assert.deepEqual(new Set(actual), new Set(expected));
  assert.equal(actual.length, expected.length);
  assert.ok(actual.indexOf(nested) < actual.indexOf(original), 'nested copy is swapped before its parent');
  assert.ok(actual.indexOf(original) < actual.indexOf(sibling), 'equal-length paths are swapped in lexical order');
  assert.equal(await readFile(join(external, 'stale.js'), 'utf8'), 'stale');
  assert.equal(await readFile(join(gitCopy, 'stale.js'), 'utf8'), 'stale');
  await assert.rejects(injectPackage(workspace, 'absent', '/work/fixture.tgz'), /No installed copies/);
});

test('injector asks the registry again when the saved package lists are out of date', async (t) => {
  const workspace = await realpath(await temp(t));
  await mkdir(join(workspace, 'node_modules', 'lib'), { recursive: true });
  const attempts: string[] = [];
  const inject = (broken: string[]) => injectPackage(workspace, 'lib', 'fixture.tgz', async (_cwd, program, args) => {
    if (program !== 'npm') return;
    const freshness = args.find((arg) => arg.startsWith('--prefer-')) ?? '';
    attempts.push(freshness);
    if (broken.includes(freshness)) throw new Error('npm error code ETARGET');
  });
  await inject(['--prefer-offline']);
  assert.deepEqual(attempts, ['--prefer-offline', '--prefer-online']);
  await assert.rejects(inject(['--prefer-offline', '--prefer-online']), /ETARGET/);
  assert.equal(attempts.length, 4, 'the registry is asked once, not forever');
});

test('injector refuses to swap an installed copy that moved after discovery', async (t) => {
  const workspace = await realpath(await temp(t));
  const first = join(workspace, 'a', 'node_modules', 'lib');
  const second = join(workspace, 'b', 'node_modules', 'lib');
  const moved = join(workspace, 'moved-lib');
  for (const copy of [first, second]) await mkdir(copy, { recursive: true });
  await writeFile(join(second, 'original.txt'), 'preserve me');
  const resolvePath = realpath;
  let redirected = false;
  // Model a replaced path without requiring permission to create a symlink or junction.
  const resolveMock = t.mock.method(filesystem, 'realpath', (path: string) => resolvePath(redirected && path === second ? moved : path));
  syncBuiltinESMExports();
  t.after(() => { resolveMock.mock.restore(); syncBuiltinESMExports(); });

  await assert.rejects(injectPackage(workspace, 'lib', 'fixture.tgz', async (cwd, program) => {
    assert.equal(cwd, first);
    if (program === 'npm') {
      await rename(second, moved);
      redirected = true;
    }
  }), { message: `Installed package moved: ${second}` });
  assert.equal(await readFile(join(moved, 'original.txt'), 'utf8'), 'preserve me');
});

test('injector default command waits for successful children and propagates process failures', async (t) => {
  const workspace = await temp(t);
  const copy = join(await realpath(workspace), 'node_modules', 'lib');
  await mkdir(copy, { recursive: true });
  const launchError = Object.assign(new Error('could not launch fixture command'), { code: 'ENOENT' });
  let outcome: [event: 'close', exit: number] | [event: 'error', error: Error] = ['close', 0];
  const programs: string[] = [];
  const spawn = t.mock.method(childProcess, 'spawn', (program: string, _args: string[], options: childProcess.SpawnOptions) => {
    programs.push(program);
    assert.equal(options.cwd, copy);
    assert.equal(options.stdio, 'inherit');
    assert.equal(options.env?.npm_config_workspaces, 'false');
    const child = new EventEmitter();
    const [event, value] = outcome;
    queueMicrotask(() => child.emit(event, value));
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { spawn.mock.restore(); syncBuiltinESMExports(); });

  await injectPackage(workspace, 'lib', 'fixture.tgz');
  assert.deepEqual(programs.splice(0), ['tar', 'npm']);
  outcome = ['close', 2];
  await assert.rejects(injectPackage(workspace, 'lib', 'fixture.tgz'), { message: `tar failed (2) in ${copy}` });
  assert.deepEqual(programs.splice(0), ['tar']);
  outcome = ['error', launchError];
  await assert.rejects(injectPackage(workspace, 'lib', 'fixture.tgz'), (error) => error === launchError);
  assert.deepEqual(programs, ['tar']);
});

test('injector CLI distinguishes missing installed copies from usage and filesystem errors', async (t) => {
  const workspace = await temp(t);
  const cli = fileURLToPath(new URL('../src/runner/injector.js', import.meta.url));
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
  const missingArguments = run(workspace, 'lib');
  assert.equal(missingArguments.status, 1);
  assert.match(missingArguments.stderr, /Expected checkout, package name and tarball/);
  const notADependent = run(workspace, 'lib', 'fixture.tgz');
  assert.equal(notADependent.status, NOT_A_DEPENDENT_EXIT);
  assert.equal(notADependent.stderr.trim(), 'No installed copies of lib in the dependent');
  const filesystemError = run(join(workspace, 'missing-checkout'), 'lib', 'fixture.tgz');
  assert.equal(filesystemError.status, 1);
  assert.match(filesystemError.stderr, /ENOENT.*missing-checkout/);
});

test('Docker resolution prefers standard installations and ignores relative PATH entries', () => {
  const windowsBin = 'C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe';
  const seen: string[] = [];
  const found = resolveDockerExecutable({ PATH: '"C:\\alternate";.' }, 'win32', (candidate) => {
    seen.push(candidate);
    return candidate === windowsBin ? candidate : undefined;
  });
  assert.equal(found, windowsBin);
  assert.deepEqual(seen, [windowsBin]);
  seen.length = 0;
  assert.equal(resolveDockerExecutable({ PATH: ':.:local/bin:/opt/docker/bin' }, 'linux', (candidate) => {
    seen.push(candidate);
    return candidate === '/opt/docker/bin/docker' ? candidate : undefined;
  }), '/opt/docker/bin/docker');
  assert.deepEqual(seen, ['/usr/bin/docker', '/usr/local/bin/docker', '/opt/docker/bin/docker']);
  assert.throws(() => resolveDockerExecutable({ PATH: '.' }, 'linux', () => undefined), /Docker executable not found/);
});

test('Docker override requires an absolute executable file', async (t) => {
  const dir = await temp(t);
  const executable = join(dir, process.platform === 'win32' ? 'container-tool.exe' : 'container-tool');
  await writeFile(executable, 'fixture');
  await chmod(executable, 0o755);
  assert.equal(resolveDockerExecutable({ BLASTRADIUS_DOCKER: executable }), await realpath(executable));
  assert.throws(() => resolveDockerExecutable({ BLASTRADIUS_DOCKER: dir }), /does not point to an executable file/);
  assert.throws(() => resolveDockerExecutable({ BLASTRADIUS_DOCKER: './docker' }), /must be an absolute/);
  assert.throws(() => resolveDockerExecutable({ BLASTRADIUS_DOCKER: '\\docker.exe' }, 'win32'), /must be an absolute/);
  if (process.platform !== 'win32') {
    await chmod(executable, 0o644);
    assert.throws(() => resolveDockerExecutable({ BLASTRADIUS_DOCKER: executable }), /does not point to an executable file/);
  }
});

test('Docker launches concurrent commands with the same once-resolved executable', async (t) => {
  const dir = await temp(t);
  const signal = new AbortController().signal;
  let binary = join(dir, 'docker');
  const first = binary;
  let lookups = 0;
  const commands: unknown[][] = [];
  const command = createDockerCommand(() => { lookups++; return binary; }, async (...args) => { commands.push(args); return 0; });
  await Promise.all([command(['info'], 'ignore', signal), command(['version'], 'inherit', signal)]);
  binary = join(dir, 'replacement');
  await command(['ps'], 1, signal);
  assert.equal(lookups, 1);
  assert.deepEqual(commands, [[first, ['info'], 'ignore', signal], [first, ['version'], 'inherit', signal], [first, ['ps'], 1, signal]]);
});

test('Docker passes resource bounds, keeps only the latest 200 lines and force-removes the container', async (t) => {
  const workspace = await temp(t);
  const logPath = join(workspace, 'test.log');
  const calls: string[][] = [];
  const sandbox = dockerSandbox('fixture', undefined, async (args, fd) => {
    calls.push(args);
    if (typeof fd === 'number') writeSync(fd, Array.from({ length: 205 }, (_, i) => `line ${i}\n`).join(''));
    return 0;
  });
  const output = await sandbox.run({ workspace, cwd: 'packages/pkg', command: 'npm test', logPath, timeoutSeconds: 30 });
  const [run, remove] = calls;
  assert.ok(run);
  const name = run[run.indexOf('--name') + 1];
  assert.match(name ?? '', /^blastradius-fixture-[a-f0-9]+$/);
  const user = dockerUser();
  assert.deepEqual(run, [
    'run', '--rm', '--init', '--name', name, '--cpus', '2', '--memory', '4g', '--pids-limit', '4096',
    ...(user ? ['--user', user, '--env', 'HOME=/tmp'] : []), ...sandboxEnv, '--security-opt', 'no-new-privileges',
    '--mount', `type=bind,"source=${resolve(workspace)}",target=/work`, '--workdir', '/work/packages/pkg',
    'node:22-bookworm', 'timeout', '--signal=KILL', '35s', 'bash', '-ec', `${shims}\nnpm test`,
  ]);
  assert.deepEqual(remove, ['rm', '-f', name]);
  assert.equal(output.status, 'pass');
  assert.equal(output.logTail.length, 200);
  assert.equal(output.logTail[0], 'line 5');
  assert.match(await readFile(logPath, 'utf8'), /^line 0\n/);
});

function dockerUser(): string | undefined {
  return process.getuid && process.getgid ? `${process.getuid()}:${process.getgid()}` : undefined;
}

test('Docker creates labelled volumes, syncs before changing directory and removes volumes best effort', async (t) => {
  const workspace = await temp(t);
  const volume = 'blastradius-volume-job';
  const calls: string[][] = [];
  const sandbox = dockerSandbox('volume', undefined, async (args) => {
    calls.push(args);
    if (args[0] === 'volume' && args[1] === 'rm') throw new Error('Docker unavailable');
    return 0;
  });
  const request = { workspace, volume, cwd: 'packages/pkg', command: 'npm test', logPath: join(workspace, 'test.log'), timeoutSeconds: 30 };
  assert.equal((await sandbox.run(request)).status, 'pass');
  const [create, run, remove] = calls;
  assert.deepEqual(create, ['volume', 'create', '--label', 'blastradius.run=volume', volume]);
  const name = run?.[4];
  assert.match(name ?? '', /^blastradius-volume-[a-f0-9]+$/);
  const user = dockerUser() ?? '1000:1000';
  // The shims run as the unprivileged user, inside setpriv, so their PATH reaches the dependent's commands.
  const script = `${shims}\ncp -a /host/. /work/\ncd -- '/work/packages/pkg'\nnpm test`;
  const expected = user ? `chown -- ${user} /work /cache\nfind /cache -mindepth 1 -maxdepth 2 -user root -exec chown -R ${user} {} +\nexec setpriv --reuid ${process.getuid?.() ?? 1000} --regid ${process.getgid?.() ?? 1000} --clear-groups bash -ec '${script.replaceAll("'", "'\\''")}'` : script;
  assert.deepEqual(run, [
    'run', '--rm', '--init', '--name', name, '--cpus', '2', '--memory', '4g', '--pids-limit', '4096',
    ...(user ? ['--user', '0:0', '--env', 'HOME=/tmp'] : []), ...sandboxEnv, '--security-opt', 'no-new-privileges',
    '--mount', `type=volume,source=${volume},target=/work`, '--mount', `type=bind,"source=${resolve(workspace)}",target=/host`,
    '--env', 'BLASTRADIUS_HOST=/host', '--mount', 'type=volume,source=blastradius-cache,target=/cache', ...cacheEnv, '--workdir', '/work', 'node:22-bookworm',
    'timeout', '--signal=KILL', '35s', 'bash', '-ec', expected,
  ]);
  assert.deepEqual(remove, ['rm', '-f', name]);
  await sandbox.run({ ...request, syncPaths: ['.blastradius-assets'] });
  const staged = calls[4]?.at(-1) ?? '';
  assert.match(staged, /cp -a -- .*\/host\/\.blastradius-assets.* \/work\//);
  assert.doesNotMatch(staged, /cp -a \/host\/\./);
  await sandbox.run({ ...request, syncPaths: [] });
  assert.doesNotMatch(calls[7]?.at(-1) ?? '', /cp -a/);
  await sandbox.removeVolume(volume);
  assert.deepEqual(calls.at(-1), ['volume', 'rm', '-f', volume]);
  await assert.rejects(sandbox.run({ ...request, volume: 'demo,target=/outside' }), /Invalid Docker volume/);
  await assert.rejects(sandbox.run({ ...request, syncPaths: ['../outside'] }), /top-level sync path/);
});

test('Docker does not start a container when labelled volume creation fails', async (t) => {
  const workspace = await temp(t);
  const calls: string[][] = [];
  const sandbox = dockerSandbox('fixture', undefined, async (args) => { calls.push(args); return 1; });
  const outcome = await sandbox.run({ workspace, volume: 'fixture-volume', command: 'npm test', logPath: join(workspace, 'test.log'), timeoutSeconds: 30 });
  assert.equal(outcome.status, 'infra-error');
  assert.deepEqual(outcome.logTail, ['Error: Docker volume create failed (exit 1)']);
  assert.deepEqual(calls.map(([verb]) => verb), ['volume', 'rm']);
});

test('Docker cleanup prunes only unused volumes labelled for the given run, including named volumes', async () => {
  await pruneRunVolumes('fixture', async (args, fd) => {
    assert.deepEqual(args, ['volume', 'prune', '--all', '--force', '--filter', 'label=blastradius.run=fixture']);
    assert.equal(fd, 'inherit');
    return 0;
  });
  await assert.rejects(pruneRunVolumes('fixture', async () => 1), /prune failed/);
  await assert.rejects(pruneRunVolumes('../outside', async () => assert.fail('invalid ID must not reach Docker')), /Invalid run ID/);
});

test('Docker deadline force-removes the container and distinguishes test failures from infrastructure', async (t) => {
  const workspace = await temp(t);
  const request = { workspace, command: 'exit 1', logPath: join(workspace, 'test.log'), timeoutSeconds: 0.01 };
  let killed = false;
  const slow = dockerSandbox('fixture', 'other:22', async (args, _fd, signal) => {
    if (args[0] === 'rm') { killed = true; return 0; }
    await delay(1_000, undefined, { signal });
    return 0;
  });
  assert.equal((await slow.run(request)).status, 'timeout');
  assert.equal(killed, true);
  for (const [code, status] of [[1, 'fail'], [125, 'infra-error'], [null, 'infra-error']] as const) {
    const sandbox = dockerSandbox('fixture', undefined, async () => code);
    assert.equal((await sandbox.run({ ...request, timeoutSeconds: 30 })).status, status);
  }
  const missing = dockerSandbox('fixture', undefined, async () => { throw new Error('missing Docker'); });
  assert.deepEqual((await missing.run({ ...request, timeoutSeconds: 30 })).logTail, ['Error: missing Docker']);
  await assert.rejects(missing.run({ ...request, cwd: '../outside' }), /cwd must be inside/);
});

test('Docker integration: real packs and tests, combined output, and deadline', {
  skip: process.env.BLASTRADIUS_DOCKER_TESTS !== '1', timeout: 180_000,
}, async (t) => {
  const root = await temp(t);
  const workspace = join(root, 'workspace');
  await mkdir(workspace);
  await writeFile(join(workspace, 'fixture.txt'), 'mounted\n');
  const sandbox = dockerSandbox('integration');
  const request = { workspace, command: 'cat fixture.txt; echo stderr >&2', logPath: join(root, 'docker.log'), timeoutSeconds: 120 };
  const result = await sandbox.run(request);
  assert.equal(result.status, 'pass', result.logTail.join('\n'));
  assert.deepEqual(result.logTail, ['mounted', 'stderr']);
  assert.equal((await sandbox.run({ ...request, command: 'sleep 30', timeoutSeconds: 2 })).status, 'timeout');

  const config = await fixtureConfig(root);
  const library = join(root, 'library-source');
  const project = join(root, 'dependent-source');
  const vendor = join(project, 'vendor', 'br-fixture');
  await mkdir(library);
  await mkdir(vendor, { recursive: true });
  const manifest = { name: 'br-fixture', version: '1.0.0', main: 'index.cjs' };
  const commit = async (dir: string, message: string) => {
    await git(dir, 'add', '.');
    await git(dir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', message);
  };
  await git(library, 'init');
  await writeFile(join(library, 'package.json'), JSON.stringify({ ...manifest, scripts: { bundle: 'node bundle.cjs' } }));
  for (const value of [1, 2]) {
    await writeFile(join(library, 'bundle.cjs'), `require('node:fs').writeFileSync('index.cjs', 'module.exports = ${value}');`);
    await commit(library, `bundle ${value}`);
    await git(library, 'tag', `build-${value}`);
  }
  await git(project, 'init');
  await writeFile(join(vendor, 'package.json'), JSON.stringify(manifest));
  await writeFile(join(project, 'package.json'), JSON.stringify({
    name: 'dependent-fixture', version: '1.0.0', dependencies: { 'br-fixture': 'file:vendor/br-fixture' },
    scripts: { test: 'node test.cjs' },
  }));
  await writeFile(join(project, 'test.cjs'), [
    "const assert = require('node:assert/strict');",
    "assert.equal(require('node:fs').existsSync(process.env.BLASTRADIUS_HOST + '/package-lock.json'), false);",
    "assert.equal(require('./package.json').setup, true);",
    "assert.equal(require('br-fixture'), 1);",
  ].join('\n'));
  await commit(project, 'test the fixture API');

  config.target = { npmName: 'br-fixture', repoUrl: pathToFileURL(library).href, baselineRef: 'build-1', candidateRef: 'build-2' };
  config.runner.flakeReruns = 0;
  const packer = libraryPacker(config, 'integration', sandbox);
  const baseline = await packer.packAt(config.target.baselineRef);
  const candidate = await packer.packAt(config.target.candidateRef);
  assert.ok(baseline.builtBundle && candidate.builtBundle);
  const comparison = await runDependent({
    config, runId: 'integration', log: new RunLog(config.paths.runsDir, 'integration'), sandbox,
    dependent: { npmName: 'dependent-fixture', repoUrl: pathToFileURL(project).href, setup: [
      `node -e 'const fs = require("node:fs"); const p = require("./package.json"); p.setup = true; fs.writeFileSync("package.json", JSON.stringify(p));'`,
      'npm install --package-lock-only --ignore-scripts',
    ] },
    tarballs: { baseline: baseline.tarball, candidate: candidate.tarball },
  });
  assert.equal(comparison.verdict, 'newly-broken', JSON.stringify(comparison));
  assert.deepEqual(comparison.baseline.map(({ status }) => status), ['pass', 'pass']);
  assert.deepEqual(comparison.candidate.map(({ status }) => status), ['fail']);
});
test('dependent uses a sparse standalone checkout, tests both tarballs and confirms a regression', async (t) => {
  const root = await temp(t);
  const config = await fixtureConfig(root);
  const dependent = config.dependents[0];
  assert.ok(dependent);
  const tarball = join(root, 'fixture.tgz');
  await writeFile(tarball, 'fixture');
  const gitArgs: string[][] = [];
  const steps: string[] = [];
  const volumes = new Set<string>();
  const runId = 'aws';
  const log = new RunLog(config.paths.runsDir, runId);
  const result = await runDependent({ config, runId, log, dependent, tarballs: { baseline: tarball, candidate: tarball },
    async runGit(workspace, ...args) {
      gitArgs.push(args);
      if (args[0] === 'checkout') await mkdir(join(workspace, dependent.subdirectory ?? ''), { recursive: true });
      return 'abc123\n';
    },
    sandbox: { async run({ workspace, volume, syncPaths, cwd, command, logPath }) {
      const step = basename(logPath, '.log');
      assert.ok(volume);
      assert.match(volume, /^blastradius-aws-[a-f0-9]+$/);
      volumes.add(volume);
      steps.push(step);
      if (step === 'setup') {
        assert.equal(syncPaths, undefined);
        assert.match(command, /fast-xml-parser.*5\.6\.0/);
      } else if (step.startsWith('inject-')) {
        assert.equal(cwd, '.');
        assert.match(command, /injector\.mjs.+fast-xml-parser.+library\.tgz/);
        const folder = syncPaths?.[0];
        assert.ok(folder);
        assert.deepEqual(syncPaths, [folder]);
        assert.ok(command.includes(`/work/${folder}/injector.mjs`));
        assert.equal(await readFile(join(workspace, folder, 'library.tgz'), 'utf8'), 'fixture');
      } else {
        assert.deepEqual(syncPaths, []);
        if (step === 'install') {
          assert.equal(cwd, '.');
          assert.ok(command.includes(`\nfor dir in '${dependent.subdirectory}'; do`));
          assert.match(command, /npm_config_workspaces=false br_npm ci/);
          assert.match(command, /npm_config_workspaces=false br_npm install$/);
        } else assert.equal(cwd, dependent.subdirectory);
      }
      if (step.startsWith('candidate-')) return { ...pass, status: 'fail', exitCode: 1 };
      return pass;
    }, async removeVolume(name) {
      assert.deepEqual([...volumes], [name]);
      steps.push('remove');
    } },
  });
  assert.deepEqual(gitArgs[2], ['fetch', '--depth=1', '--filter=blob:none', '--', 'origin', 'v3.1031.0']);
  assert.deepEqual(gitArgs[3], ['sparse-checkout', 'set', '--no-cone', '--', '/packages-internal/xml-builder/']);
  assert.deepEqual(steps, ['setup', 'install', 'inject-baseline-1', 'baseline-1', 'inject-candidate-1', 'candidate-1',
    'candidate-2', 'candidate-3', 'inject-baseline-2', 'baseline-2', 'remove']);
  assert.equal(result.commit, 'abc123');
  assert.equal(result.verdict, 'newly-broken');
  assert.equal(result.candidate.length, 3);
  assert.deepEqual(readRunLog(config.paths.runsDir, runId).map(({ agent, event }) => `${agent}:${event}`), [
    'runner:job.started', 'runner:install.done', 'runner:baseline.pass', 'runner:candidate.fail',
    'runner:candidate.fail', 'runner:candidate.fail', 'runner:baseline.pass', 'runner:verdict',
  ]);
});

test('dependent checks locks in the volume and removes the volume even when tests time out', async (t) => {
  const root = await temp(t);
  const config = await fixtureConfig(root);
  const tarball = join(root, 'fixture.tgz');
  await writeFile(tarball, 'fixture');
  const runId = 'lock-timeout';
  const volumes: (string | undefined)[] = [];
  const removed: string[] = [];
  const result = await runDependent({ config, runId, log: new RunLog(config.paths.runsDir, runId),
    dependent: { npmName: 'fixture', repoUrl: 'https://github.com/fixture/repo', subdirectory: 'packages/fixture' },
    tarballs: { baseline: tarball, candidate: tarball },
    async runGit(workspace, ...args) {
      if (args[0] === 'fetch') assert.equal(args.at(-1), 'HEAD');
      if (args[0] === 'checkout') await mkdir(join(workspace, 'packages/fixture'), { recursive: true });
      return 'commit';
    },
    sandbox: { async run({ command, logPath, volume, syncPaths }) {
      volumes.push(volume);
      if (basename(logPath) === 'install.log') {
        assert.equal(syncPaths, undefined);
        assert.ok(command.includes("\nfor dir in 'packages/fixture' '.'; do"));
        for (const part of ['package-lock.json', 'npm-shrinkwrap.json', 'npm ci', 'pnpm-lock.yaml', 'corepack pnpm install --frozen-lockfile',
          'yarn.lock', '# yarn lockfile v1', 'corepack yarn install --frozen-lockfile', 'YARN_NODE_LINKER=node-modules corepack yarn install --immutable',
          // A stale lockfile falls back to a normal install, as npm ci does, instead of failing the dependent.
          'corepack pnpm install --no-frozen-lockfile', 'corepack yarn install --non-interactive --mutex file:/cache/yarn.mutex',
          'YARN_ENABLE_IMMUTABLE_INSTALLS=false YARN_NODE_LINKER=node-modules corepack yarn install;']) {
          assert.ok(command.includes(part), part);
        }
        assert.match(command, /npm install$/);
      }
      if (command === testCommandFor({})) return { ...pass, status: 'timeout', exitCode: null };
      return pass;
    }, async removeVolume(name) { removed.push(name); } },
  });
  assert.match(removed[0] ?? '', /^blastradius-lock-timeout-[a-f0-9]+$/);
  assert.deepEqual(volumes, Array(3).fill(removed[0]));
  assert.equal(removed.length, 1);
  assert.equal(result.verdict, 'timeout');
  assert.equal(result.baseline[0]?.status, 'timeout');
  assert.match(result.error ?? '', /baseline-1: timeout/);
});

test('dependent removes its volume on checkout failure without starting a container', async (t) => {
  const root = await temp(t);
  const config = await fixtureConfig(root);
  const tarball = join(root, 'fixture.tgz');
  const runId = 'clone-failure';
  const removed: string[] = [];
  const result = await runDependent({ config, runId, log: new RunLog(config.paths.runsDir, runId),
    dependent: { npmName: 'fixture', repoUrl: 'https://github.com/fixture/repo' },
    tarballs: { baseline: tarball, candidate: tarball },
    async runGit() { throw new Error('clone failed'); },
    sandbox: { async run() { assert.fail('should not install'); }, async removeVolume(name) { removed.push(name); } },
  });
  assert.equal(result.verdict, 'infra-error');
  assert.equal(result.error, 'clone failed');
  assert.equal(removed.length, 1);
  assert.match(removed[0] ?? '', /^blastradius-clone-failure-[a-f0-9]+$/);
});
test('dependent setup failures get verdicts that name the dependent, and only machine faults stay infra-error', async (t) => {
  const root = await temp(t);
  const config = await fixtureConfig(root);
  const tarball = join(root, 'fixture.tgz');
  await writeFile(tarball, 'fixture');
  const failGit = (message: string) => async (_workspace: string, ...args: string[]) => {
    if (args[0] === 'checkout') throw new Error(`Command failed: git checkout\n${message}`);
    return 'commit';
  };
  const okGit = async (workspace: string, ...args: string[]) => {
    if (args[0] === 'checkout') await mkdir(workspace, { recursive: true });
    return 'commit';
  };
  const fail = (exitCode: number, tail: string[]): SandboxResult => ({ status: 'fail', exitCode, durationMs: 1, logTail: tail });
  const cases: [string, Parameters<typeof runDependent>[0]['runGit'], Record<string, SandboxResult>, Verdict][] = [
    ['private repo', failGit("fatal: could not read Username for 'https://github.com': terminal prompts disabled"), {}, 'unavailable'],
    ['long paths', failGit('error: unable to create file a/b/c.ejs: Filename too long'), {}, 'unavailable'],
    ['network clone', failGit('fatal: unable to access: Could not resolve host: github.com'), {}, 'infra-error'],
    ['peer conflict', okGit, { install: fail(1, ['npm error code ERESOLVE']) }, 'install-failed'],
    ['setup fails', okGit, { setup: fail(2, ['tsc: error']) }, 'install-failed'],
    ['registry reset', okGit, { install: fail(1, ['npm error code ECONNRESET', 'npm error network aborted']) }, 'infra-error'],
    ['out of memory', okGit, { install: fail(1, ["cp: error reading '/host/./src/util.js': Cannot allocate memory"]) }, 'infra-error'],
    ['unreadable cache', okGit, { install: fail(1, ['npm error code EACCES', 'npm error path /cache/npm/_cacache/tmp']) }, 'infra-error'],
    ['slow install', okGit, { install: { status: 'timeout', exitCode: null, durationMs: 1, logTail: [] } }, 'timeout'],
    ['not installed', okGit, { 'inject-baseline-1': fail(78, ['No installed copies of fast-xml-parser in the dependent']) }, 'not-a-dependent'],
    ['inject crash', okGit, { 'inject-baseline-1': fail(1, ['tar: Unexpected EOF']) }, 'infra-error'],
    ['killed container', okGit, { 'baseline-1': { status: 'infra-error', exitCode: null, durationMs: 1, logTail: [] } }, 'infra-error'],
  ];
  for (const [name, runGit, outcomes, expected] of cases) {
    const runId = `setup-${name.replaceAll(' ', '-')}`;
    const timeouts: Record<string, number> = {};
    const result = await runDependent({ config, runId, log: new RunLog(config.paths.runsDir, runId),
      dependent: { npmName: 'fixture', repoUrl: 'https://github.com/fixture/repo', setup: ['true'], testTimeoutSeconds: 42 },
      tarballs: { baseline: tarball, candidate: tarball }, runGit,
      sandbox: { async run({ logPath, timeoutSeconds }) {
        const step = basename(logPath, '.log');
        timeouts[step] = timeoutSeconds;
        return outcomes[step] ?? pass;
      }, async removeVolume() { /* fixture */ } },
    });
    assert.equal(result.verdict, expected, name);
    if (expected === 'compatible') {
      assert.equal(timeouts.install, config.runner.buildTimeoutSeconds);
      assert.equal(timeouts['baseline-1'], 42);
    }
  }
  const runId = 'setup-timeouts';
  const timeouts: Record<string, number> = {};
  await runDependent({ config, runId, log: new RunLog(config.paths.runsDir, runId),
    dependent: { npmName: 'fixture', repoUrl: 'https://github.com/fixture/repo', testTimeoutSeconds: 42 },
    tarballs: { baseline: tarball, candidate: tarball }, runGit: okGit,
    sandbox: { async run({ logPath, timeoutSeconds }) { timeouts[basename(logPath, '.log')] = timeoutSeconds; return pass; },
      async removeVolume() { /* fixture */ } },
  });
  assert.equal(timeouts.install, config.runner.buildTimeoutSeconds);
  assert.equal(timeouts['inject-baseline-1'], config.runner.buildTimeoutSeconds);
  assert.equal(timeouts['baseline-1'], 42);
  const slowInstall: Record<string, number> = {};
  await runDependent({ config, runId: 'setup-install-limit', log: new RunLog(config.paths.runsDir, 'setup-install-limit'),
    dependent: { npmName: 'fixture', repoUrl: 'https://github.com/fixture/repo', buildTimeoutSeconds: 1800 },
    tarballs: { baseline: tarball, candidate: tarball }, runGit: okGit,
    sandbox: { async run({ logPath, timeoutSeconds }) { slowInstall[basename(logPath, '.log')] = timeoutSeconds; return pass; },
      async removeVolume() { /* fixture */ } },
  });
  assert.equal(slowInstall.install, 1800);
  assert.equal(slowInstall['baseline-1'], config.runner.testTimeoutSeconds);
});

test('npm recovery retries the network, falls back from a stale lockfile and resolves peer conflicts in real bash', {
  skip: process.platform === 'win32' && !process.env.BLASTRADIUS_BASH ? 'needs bash' : false,
}, async (t) => {
  const root = await temp(t);
  const bin = join(root, 'bin');
  await mkdir(join(root, 'pkg'), { recursive: true });
  await mkdir(bin);
  await writeFile(join(root, 'pkg', 'package-lock.json'), '{}');
  // Fake npm: reset once, then report an out-of-sync lockfile for ci, then a peer conflict, then succeed with --legacy-peer-deps.
  await writeFile(join(bin, 'npm'), `#!/usr/bin/env bash
echo "$*" >> "${root.replaceAll('\\', '/')}/calls"
n=$(wc -l < "${root.replaceAll('\\', '/')}/calls")
if (( n == 1 )); then echo 'npm error code ECONNRESET'; exit 1; fi
if [[ $1 == ci ]]; then echo 'npm error code EUSAGE'; exit 1; fi
if [[ $* != *--legacy-peer-deps* ]]; then echo 'npm error code ERESOLVE'; exit 1; fi
exit 0
`, { mode: 0o755 });
  const { spawnSync } = await import('node:child_process');
  const bash = process.env.BLASTRADIUS_BASH ?? 'bash';
  const unix = (path: string) => path.replaceAll('\\', '/').replace(/^([A-Za-z]):/, (_m, d: string) => `/${d.toLowerCase()}`);
  const script = `export PATH=${unix(bin)}:$PATH BR_NPM_RETRY_SECONDS=0\ncd ${unix(root)}\n${installCommand('pkg', true)}`;
  const run = spawnSync(bash, ['-ec', script], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const calls = (await readFile(join(root, 'calls'), 'utf8')).trim().split('\n');
  assert.deepEqual(calls, ['ci', 'ci', 'install', 'install --legacy-peer-deps']);
  assert.match(run.stderr, /transient npm network error/);
  assert.match(run.stderr, /falling back to npm install/);
});

test('dependents build against the injected library before their default tests, but explicit commands run as given', () => {
  const command = testCommandFor({});
  assert.match(command, /pnpm-lock\.yaml.*pm=pnpm/);
  assert.match(command, /yarn\.lock.*pm=yarn/);
  assert.match(command, /bun\.lock.*pm=bun/);
  assert.match(installCommand('.', false), /bun install --frozen-lockfile/);
  assert.ok(command.indexOf('"$pm" run build') < command.indexOf('"$pm" run test'));
  assert.equal(testCommandFor({ testCommand: 'npx vitest run src' }), 'npx vitest run src');
});

test('a failing baseline is rerun once, so baseline-broken means it failed twice', async (t) => {
  const root = await temp(t);
  const config = await fixtureConfig(root);
  const tarball = join(root, 'fixture.tgz');
  await writeFile(tarball, 'fixture');
  for (const [second, expected] of [['fail', 'baseline-broken'], ['pass', 'flaky']] as const) {
    const runId = `confirm-${second}`;
    const steps: string[] = [];
    const result = await runDependent({ config, runId, log: new RunLog(config.paths.runsDir, runId),
      dependent: { npmName: 'fixture', repoUrl: 'https://github.com/fixture/repo' }, tarballs: { baseline: tarball, candidate: tarball },
      async runGit(workspace, ...args) { if (args[0] === 'checkout') await mkdir(workspace, { recursive: true }); return 'commit'; },
      sandbox: { async run({ logPath }) {
        const step = basename(logPath, '.log');
        steps.push(step);
        if (step === 'baseline-1' || (step === 'baseline-2' && second === 'fail')) return { ...pass, status: 'fail', exitCode: 1 };
        return pass;
      }, async removeVolume() { /* fixture */ } },
    });
    assert.equal(result.verdict, expected);
    assert.deepEqual(steps, ['install', 'inject-baseline-1', 'baseline-1', 'baseline-2', 'inject-candidate-1', 'candidate-1']);
  }
});

test('trials restore checkout fidelity once and leave no BlastRadius files behind in the dependent', async (t) => {
  const root = await temp(t);
  const config = await fixtureConfig(root);
  const tarball = join(root, 'fixture.tgz');
  await writeFile(tarball, 'fixture');
  const commands = new Map<string, string>();
  await runDependent({ config, runId: 'clean', log: new RunLog(config.paths.runsDir, 'clean'),
    dependent: { npmName: 'fixture', repoUrl: 'https://github.com/fixture/repo' }, tarballs: { baseline: tarball, candidate: tarball },
    async runGit(workspace, ...args) { if (args[0] === 'checkout') await mkdir(workspace, { recursive: true }); return 'commit'; },
    sandbox: { async run({ logPath, command }) { commands.set(basename(logPath, '.log'), command); return pass; },
      async removeVolume() { /* fixture */ } },
  });
  assert.deepEqual([...commands].filter(([, command]) => command.includes('reset --hard')).map(([step]) => step), ['install']);
  for (const step of ['inject-baseline-1', 'inject-candidate-1']) {
    assert.match(commands.get(step) ?? '', /^trap 'rm -rf -- .*\/work\/\.blastradius-\w+.*' EXIT\nnode /);
    assert.match(commands.get(step) ?? '', /library\.tgz'\nfind \/work .*-name \.wireit.*-exec rm -rf/);
  }
});

test('a trial that only replays cached results is never accepted as a pass', async (t) => {
  assert.ok(replayedFromCache(['  Time:    891ms \u001b[35m>>> FULL TURBO\u001b[0m']));
  assert.ok(replayedFromCache(['\u2705 Ran 0 scripts and skipped 3 in 0.1s.']));
  assert.ok(!replayedFromCache(['\u2705 Ran 2 scripts and skipped 0 in 133.9s.', 'Cached:    0 cached, 14 total']));
  const root = await temp(t);
  const config = await fixtureConfig(root);
  const tarball = join(root, 'fixture.tgz');
  await writeFile(tarball, 'fixture');
  const result = await runDependent({ config, runId: 'replay', log: new RunLog(config.paths.runsDir, 'replay'),
    dependent: { npmName: 'fixture', repoUrl: 'https://github.com/fixture/repo' }, tarballs: { baseline: tarball, candidate: tarball },
    async runGit(workspace, ...args) { if (args[0] === 'checkout') await mkdir(workspace, { recursive: true }); return 'commit'; },
    sandbox: { async run({ logPath }) {
      return basename(logPath) === 'candidate-1.log' ? { ...pass, logTail: ['>>> FULL TURBO'] } : pass;
    }, async removeVolume() { /* fixture */ } },
  });
  assert.equal(result.verdict, 'infra-error');
  assert.match(result.error ?? '', /replayed cached results/);
});

test('a third baseline run decides when one baseline rerun fails and the candidate always fails', async (t) => {
  const root = await temp(t);
  const config = await fixtureConfig(root);
  const tarball = join(root, 'fixture.tgz');
  await writeFile(tarball, 'fixture');
  for (const [third, expected] of [['pass', 'newly-broken'], ['fail', 'flaky']] as const) {
    const runId = `tiebreak-${third}`;
    const steps: string[] = [];
    const result = await runDependent({ config, runId, log: new RunLog(config.paths.runsDir, runId),
      dependent: { npmName: 'fixture', repoUrl: 'https://github.com/fixture/repo' }, tarballs: { baseline: tarball, candidate: tarball },
      async runGit(workspace, ...args) { if (args[0] === 'checkout') await mkdir(workspace, { recursive: true }); return 'commit'; },
      sandbox: { async run({ logPath }) {
        const step = basename(logPath, '.log');
        steps.push(step);
        const fails = step.startsWith('candidate-') || step === 'baseline-2' || (step === 'baseline-3' && third === 'fail');
        return fails ? { ...pass, status: 'fail', exitCode: 1 } : pass;
      }, async removeVolume() { /* fixture */ } },
    });
    assert.equal(result.verdict, expected);
    assert.deepEqual(steps.slice(-3), ['inject-baseline-2', 'baseline-2', 'baseline-3']);
  }
});

test('a dependent can ask for another Node major, and every step uses it', async (t) => {
  const root = await temp(t);
  const config = await fixtureConfig(root);
  const tarball = join(root, 'fixture.tgz');
  await writeFile(tarball, 'fixture');
  const commands: string[] = [];
  await runDependent({ config, runId: 'node24', log: new RunLog(config.paths.runsDir, 'node24'),
    dependent: { npmName: 'fixture', repoUrl: 'https://github.com/fixture/repo', nodeMajor: 24 }, tarballs: { baseline: tarball, candidate: tarball },
    async runGit(workspace, ...args) { if (args[0] === 'checkout') await mkdir(workspace, { recursive: true }); return 'commit'; },
    sandbox: { async run({ command }) { commands.push(command); return pass; }, async removeVolume() { /* fixture */ } },
  });
  assert.equal(commands.length, 5);
  for (const command of commands) assert.match(command, /^test -x \/opt\/node24\/bin\/node; export PATH="\/opt\/node24\/bin:\$PATH"\n/);
});

test('a candidate that stops building is a break even when the baseline tests already fail', async (t) => {
  const root = await temp(t);
  const config = await fixtureConfig(root);
  const tarball = join(root, 'fixture.tgz');
  await writeFile(tarball, 'fixture');
  const dependent = { npmName: 'fixture', repoUrl: 'https://github.com/fixture/repo' };
  const runGit = async (workspace: string, ...args: string[]) => { if (args[0] === 'checkout') await mkdir(workspace, { recursive: true }); return 'commit'; };
  const fail = (exitCode: number): SandboxResult => ({ ...pass, status: 'fail', exitCode });
  for (const [candidateExit, expected, mixed] of [[BUILD_FAILED_EXIT, 'newly-broken', false], [BUILD_FAILED_EXIT, 'newly-broken', true],
    [1, 'baseline-broken', false]] as const) {
    const runId = `build-${candidateExit}-${mixed}`;
    let retestExit = 1;
    const sandbox = { async run({ logPath }: { logPath: string }) {
      const step = basename(logPath, '.log');
      return step === 'baseline-2' && mixed ? pass : step.startsWith('baseline-') ? fail(1) : step.startsWith('candidate-') ? fail(candidateExit) : step === 'retest' ? fail(retestExit) : pass;
    }, async removeVolume() { /* fixture */ } };
    const result = await runDependent({ config, runId, log: new RunLog(config.paths.runsDir, runId), dependent, runGit, sandbox,
      tarballs: { baseline: tarball, candidate: tarball }, retainInstall: true });
    assert.equal(result.verdict, expected);
    assert.equal(result.buildOnly, expected === 'newly-broken' ? true : undefined);
    if (expected !== 'newly-broken') continue;
    assert.equal(result.candidate.length, 1 + config.runner.flakeReruns);
    const retest = () => retestDependent({ config, runId, dependent, sandbox, runGit, commit: 'commit', tarball, step: 'retest' });
    assert.equal((await retest()).status, 'pass');
    retestExit = BUILD_FAILED_EXIT;
    assert.equal((await retest()).status, 'fail');
  }
});

test('only results a dropped connection could have caused are suspect', () => {
  const result = (verdict: Verdict, logTail: string[] = []) => ({ npmName: 'x', commit: 'c', baseline: [{ ...pass, logTail }], candidate: [], verdict });
  for (const verdict of ['infra-error', 'timeout', 'install-failed', 'unavailable'] as const) assert.ok(networkSuspect(result(verdict)));
  for (const verdict of ['newly-broken', 'baseline-broken', 'flaky'] as const) {
    assert.ok(!networkSuspect(result(verdict, ['AssertionError: 1 !== 2'])));
    assert.ok(networkSuspect(result(verdict, ['Error: getaddrinfo ENOTFOUND example.com'])));
  }
  assert.ok(!networkSuspect(result('compatible', ['retried after ECONNRESET'])));
});
