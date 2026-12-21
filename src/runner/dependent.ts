import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { basename, join, posix, resolve } from 'node:path';
import type { Config, Dependent } from '../config.js';
import { git, type Git } from '../library/git.js';
import { exists } from '../state/atomic.js';
import type { RunLog } from '../state/run-log.js';
import { runPath } from '../state/run-path.js';
import type { SandboxResult, SandboxRunner } from './docker.js';
import { inside } from './injector.js';

export type Verdict = 'newly-broken' | 'flaky' | 'baseline-broken' | 'compatible' | 'infra-error';

export function classifyVerdict(baseline: readonly SandboxResult['status'][], candidate: readonly SandboxResult['status'][]): Verdict {
  if (baseline.length === 0 || candidate.length === 0 ||
      [...baseline, ...candidate].some((status) => status === 'timeout' || status === 'infra-error')) return 'infra-error';
  if (baseline[0] === 'fail') return 'baseline-broken';
  if (baseline.includes('fail') || (candidate.includes('pass') && candidate.includes('fail'))) return 'flaky';
  return candidate.includes('fail') ? 'newly-broken' : 'compatible';
}

export type DependentResult = {
  npmName: string;
  commit: string | null;
  baseline: SandboxResult[];
  candidate: SandboxResult[];
  verdict: Verdict;
  error?: string;
};

async function installPlan(root: string, cwd: string, sparse: boolean) {
  for (const directory of [...new Set([cwd, ...(sparse ? [] : ['.'])])]) {
    const dir = join(root, directory);
    if (await exists(join(dir, 'package-lock.json')) || await exists(join(dir, 'npm-shrinkwrap.json'))) {
      return { cwd: directory, command: 'npm ci' };
    }
    if (await exists(join(dir, 'pnpm-lock.yaml'))) {
      return { cwd: directory, command: 'corepack pnpm install --frozen-lockfile' };
    }
    const yarn = join(dir, 'yarn.lock');
    if (await exists(yarn)) {
      const classic = (await readFile(yarn, 'utf8')).includes('# yarn lockfile v1');
      return { cwd: directory, command: classic ? 'corepack yarn install --frozen-lockfile'
        : 'YARN_NODE_LINKER=node-modules corepack yarn install --immutable' };
    }
  }
  return { cwd, command: 'npm install' };
}

async function checkout(workspace: string, dependent: Dependent, runGit: Git): Promise<string> {
  await mkdir(workspace, { recursive: true });
  await runGit(workspace, 'init', '--quiet');
  await runGit(workspace, 'remote', 'add', 'origin', dependent.repoUrl);
  const folder = dependent.sparse ? dependent.subdirectory : undefined;
  await runGit(workspace, 'fetch', '--depth=1', ...(folder ? ['--filter=blob:none'] : []), '--', 'origin', dependent.ref ?? 'HEAD');
  if (folder) {
    // An anchored non-cone pattern avoids checking out the monorepo's root manifest and lockfile.
    const literal = folder.replace(/[*?\[\]]/g, '\\$&');
    await runGit(workspace, 'sparse-checkout', 'set', '--no-cone', '--', `/${literal}/`);
  }
  await runGit(workspace, 'checkout', '--detach', 'FETCH_HEAD');
  return (await runGit(workspace, 'rev-parse', 'HEAD')).trim();
}

function workName(npmName: string): string {
  const hash = createHash('sha256').update(npmName).digest('hex').slice(0, 12);
  return `${npmName.replace(/[^a-z0-9._-]/g, '-').slice(0, 70)}-${hash}`;
}

function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export async function runDependent({ config, runId, log, dependent, sandbox, tarballs, runGit = git }: {
  config: Config; runId: string; log: RunLog; dependent: Dependent; sandbox: SandboxRunner;
  tarballs: Record<'baseline' | 'candidate', string>; runGit?: Git;
}): Promise<DependentResult> {
  const name = workName(dependent.npmName);
  const workspace = resolve(runPath(config.paths.stateDir, runId, 'work', name));
  const cwd = dependent.subdirectory ?? '.';
  const result: DependentResult = { npmName: dependent.npmName, commit: null, baseline: [], candidate: [], verdict: 'infra-error' };
  const event = (event: string, detail?: string) => log.append({ agent: 'runner', phase: 'matrix', item: dependent.npmName, event, detail });
  const run = (step: string, command: string, directory = cwd) => sandbox.run({
    workspace, cwd: directory, command, timeoutSeconds: config.runner.testTimeoutSeconds,
    logPath: runPath(config.paths.runsDir, runId, 'jobs', name, `${step}.log`),
  });

  event('job.started');
  try {
    await rm(workspace, { recursive: true, force: true });
    result.commit = await checkout(workspace, dependent, runGit);
    if (!inside(await realpath(workspace), await realpath(join(workspace, cwd)))) throw new Error('Subdirectory escapes checkout');
    if (dependent.setup?.length) await requirePass('setup', dependent.setup.join('\n'));
    const plan = await installPlan(workspace, cwd, dependent.sparse === true);
    const standalone = dependent.sparse && plan.command.startsWith('npm ') ? 'npm_config_workspaces=false ' : '';
    await requirePass('install', `${standalone}${plan.command}`, plan.cwd);
    event('install.done');
    await trial('baseline', true);
    await trial('candidate', true);
    if (result.baseline[0]?.status === 'pass' && result.candidate[0]?.status === 'fail') {
      for (let i = 0; i < config.runner.flakeReruns; i++) await trial('candidate', false);
      await trial('baseline', true);
    }
    result.verdict = classifyVerdict(result.baseline.map(({ status }) => status), result.candidate.map(({ status }) => status));
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
  }
  event('verdict', result.verdict);
  return result;

  async function requirePass(step: string, command: string, directory?: string): Promise<void> {
    const outcome = await run(step, command, directory);
    if (outcome.status !== 'pass') throw new Error(`${step}: ${outcome.status}\n${outcome.logTail.join('\n')}`);
  }

  async function trial(version: 'baseline' | 'candidate', inject: boolean): Promise<void> {
    const attempts = result[version];
    const step = `${version}-${attempts.length + 1}`;
    if (inject) {
      const staging = await mkdtemp(join(workspace, '.blastradius-'));
      try {
        await copyFile(new URL('./injector.js', import.meta.url), join(staging, 'injector.mjs'));
        await copyFile(tarballs[version], join(staging, 'library.tgz'));
        const assets = posix.join('/work', basename(staging));
        await requirePass(`inject-${step}`, `node ${quote(`${assets}/injector.mjs`)} /work ${quote(config.target.npmName)} ${quote(`${assets}/library.tgz`)}`, '.');
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
    }
    const outcome = await run(step, dependent.testCommand ?? 'npm test');
    attempts.push(outcome);
    event(`${version}.${outcome.status === 'pass' ? 'pass' : 'fail'}`, `${outcome.status} (${outcome.durationMs}ms)`);
    if (outcome.status === 'timeout' || outcome.status === 'infra-error') throw new Error(`${step}: ${outcome.status}`);
  }
}
