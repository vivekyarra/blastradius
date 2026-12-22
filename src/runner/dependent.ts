import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { basename, join, posix, resolve } from 'node:path';
import type { Config, Dependent } from '../config.js';
import { git, type Git } from '../library/git.js';
import type { RunLog } from '../state/run-log.js';
import { runPath } from '../state/run-path.js';
import { stripColours } from '../text.js';
import { shellQuote, workspaceVolume, type SandboxResult, type SandboxRunner } from './docker.js';
import { inside } from './injector.js';
import { readJson, writeJsonAtomic } from '../state/atomic.js';

export type Verdict = 'newly-broken' | 'flaky' | 'baseline-broken' | 'compatible' | 'timeout'
  | 'not-a-dependent' | 'unavailable' | 'install-failed' | 'infra-error';

/** Verdicts that describe the dependent itself, not a fault of the test machine. They are final and never retried. */
export const excludedVerdicts: readonly Verdict[] = ['baseline-broken', 'flaky', 'timeout', 'not-a-dependent', 'unavailable', 'install-failed'];

/** A setup outcome that is a property of the dependent (or its source), so it gets its own verdict instead of infra-error. */
export class DependentSetupError extends Error {
  constructor(readonly verdict: Exclude<Verdict, 'newly-broken' | 'flaky' | 'baseline-broken' | 'compatible' | 'infra-error'>, message: string) {
    super(message);
  }
}

/** Exit code the injector uses when the dependent has no installed copy of the target package. */
export const NOT_A_DEPENDENT_EXIT = 78;
const transientNetwork = /\b(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|EPIPE|ENOTFOUND|socket hang up|network aborted)\b|\b(?:502|503|504) (?:Bad Gateway|Service Unavailable|Gateway Time-?out)\b/i;
/** The host ran out of something; retrying can succeed and the dependent is not at fault. */
const machineFault = /Cannot allocate memory|No space left on device|\bENOMEM\b|\bENOSPC\b|Resource temporarily unavailable|\bEACCES\b[\s\S]*\/cache\//i;
const unreachableRepo = /could not read Username|Repository not found|Authentication failed|terminal prompts disabled|returned error: 40[134]/i;
const uncheckoutable = /Filename too long|unable to create file|cannot create directory|invalid path|Invalid argument/i;

/** Exit code of a trial whose build failed before any test ran. */
export const BUILD_FAILED_EXIT = 97;

/** The candidate never builds while the baseline always does: a break, whatever unrelated tests do on the baseline. */
export function buildBreak(baseline: readonly SandboxResult[], candidate: readonly SandboxResult[]): boolean {
  const buildFailed = ({ status, exitCode }: SandboxResult) => status === 'fail' && exitCode === BUILD_FAILED_EXIT;
  return baseline.length >= 2 && candidate.length >= 2 && candidate.every(buildFailed)
    && baseline.every((run) => (run.status === 'pass' || run.status === 'fail') && !buildFailed(run));
}

export const showsNetworkTrouble = (lines: readonly string[]) => transientNetwork.test(lines.join('\n'));

/** Could a dropped connection have produced this result? */
export function networkSuspect({ verdict, error, baseline, candidate }: DependentResult): boolean {
  if (verdict === 'compatible') return false;
  return ['infra-error', 'timeout', 'install-failed', 'unavailable'].includes(verdict)
    || showsNetworkTrouble([error ?? '', ...[...baseline, ...candidate].flatMap(({ logTail }) => logTail)]);
}

export function classifyVerdict(baseline: readonly SandboxResult['status'][], candidate: readonly SandboxResult['status'][]): Verdict {
  const all = [...baseline, ...candidate];
  if (all.includes('timeout')) return 'timeout';
  if (baseline.length === 0 || candidate.length === 0 || all.includes('infra-error')) return 'infra-error';
  if (baseline.every((status) => status === 'fail')) return 'baseline-broken';
  // A candidate that fails every run is a break when the baseline passes most of its runs; anything less certain is flaky.
  const passes = baseline.filter((status) => status === 'pass').length;
  const baselineHolds = passes === baseline.length || (passes >= 2 && passes > baseline.length - passes);
  const candidateMixed = candidate.includes('pass') && candidate.includes('fail');
  if (candidateMixed || (baseline.includes('fail') && !(baselineHolds && candidate.includes('fail')))) return 'flaky';
  return candidate.includes('fail') ? 'newly-broken' : 'compatible';
}

export type DependentResult = {
  npmName: string;
  commit: string | null;
  baseline: SandboxResult[];
  candidate: SandboxResult[];
  verdict: Verdict;
  /** Only the build decides for this dependent, because its tests also fail on the baseline, at least sometimes. */
  buildOnly?: true;
  error?: string;
  weeklyDownloads?: number;
};

// npm with recovery: retry transient network errors, fall back from an out-of-sync lockfile to npm install,
// and retry a peer-dependency conflict with --legacy-peer-deps (what the dependent's own developers would do).
const npmRecovery = `br_npm() {
  local mode=$1 extra=() attempt
  for attempt in 1 2 3 4; do
    set +e; npm "$mode" "\${extra[@]}" 2>&1 | tee /tmp/br-npm.log; local code=\${PIPESTATUS[0]}; set -e
    if (( code == 0 )); then return 0; fi
    if grep -Eqi 'ECONNRESET|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED|socket hang up|network aborted' /tmp/br-npm.log; then
      local wait=$((attempt * \${BR_NPM_RETRY_SECONDS:-20}))
      echo "blastradius: transient npm network error; retrying in \${wait}s" >&2; sleep "$wait"
    elif [[ $mode == ci ]] && grep -Eq 'EUSAGE|in sync|npm-shrinkwrap.json are in sync' /tmp/br-npm.log; then
      echo 'blastradius: lockfile out of sync; falling back to npm install' >&2; mode=install
    elif grep -q 'ERESOLVE' /tmp/br-npm.log && (( \${#extra[@]} == 0 )); then
      echo 'blastradius: peer dependency conflict; retrying with --legacy-peer-deps' >&2; extra=(--legacy-peer-deps)
    else
      return "$code"
    fi
  done
  return 1
}`;

// Run scripts with the project's own package manager: yarn and pnpm scripts can use syntax npm does not understand.
const defaultTrial = `pm=npm
for dir in . /work; do
  if [[ -e "$dir/package-lock.json" || -e "$dir/npm-shrinkwrap.json" ]]; then break
  elif [[ -e "$dir/pnpm-lock.yaml" ]]; then pm=pnpm; break
  elif [[ -e "$dir/bun.lock" || -e "$dir/bun.lockb" ]]; then pm=bun; break
  elif [[ -e "$dir/yarn.lock" ]]; then pm=yarn; export YARN_NODE_LINKER=node-modules; break; fi
done
if node -e 'process.exit(require("./package.json").scripts?.build ? 0 : 1)'; then "$pm" run build || exit ${BUILD_FAILED_EXIT}; fi
"$pm" run test`;

/**
 * The command a trial runs. Without an explicit command, build first so the dependent compiles against the injected
 * library, as its own CI would; this is where type-declaration breaks surface. Projects without a build script skip it.
 */
export function testCommandFor(dependent: Pick<Dependent, 'testCommand'>): string {
  return dependent.testCommand ?? defaultTrial;
}

export function installCommand(cwd: string, sparse: boolean): string {
  // Setup can create or change lockfiles in the volume, so choose the installer there.
  const directories = [...new Set([cwd, ...(sparse ? [] : ['.'])])].map(shellQuote).join(' ');
  const npm = sparse ? 'npm_config_workspaces=false br_npm' : 'br_npm';
  return `${npmRecovery}
for dir in ${directories}; do
  if [[ -e "$dir/package-lock.json" || -e "$dir/npm-shrinkwrap.json" ]]; then
    cd -- "$dir"; ${npm} ci; exit
  elif [[ -e "$dir/pnpm-lock.yaml" ]]; then
    cd -- "$dir"
    corepack pnpm install --frozen-lockfile || { echo 'blastradius: pnpm lockfile out of date; installing without --frozen-lockfile' >&2
      corepack pnpm install --no-frozen-lockfile; }
    exit
  elif [[ -e "$dir/bun.lock" || -e "$dir/bun.lockb" ]]; then
    cd -- "$dir"
    bun install --frozen-lockfile || { echo 'blastradius: bun lockfile out of date; installing without --frozen-lockfile' >&2; bun install --no-frozen-lockfile; }
    exit
  elif [[ -e "$dir/yarn.lock" ]]; then
    cd -- "$dir"
    if grep -Fq '# yarn lockfile v1' yarn.lock; then
      corepack yarn install --frozen-lockfile --mutex file:/cache/yarn.mutex || { echo 'blastradius: yarn lockfile out of date; installing without --frozen-lockfile' >&2
        corepack yarn install --non-interactive --mutex file:/cache/yarn.mutex; }
    else
      YARN_NODE_LINKER=node-modules corepack yarn install --immutable || { echo 'blastradius: yarn lockfile out of date; installing without --immutable' >&2
        YARN_ENABLE_IMMUTABLE_INSTALLS=false YARN_NODE_LINKER=node-modules corepack yarn install; }
    fi
    exit
  fi
done
cd -- ${shellQuote(cwd)}
${npm} install`;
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

/** Turn a failed checkout into a verdict when the cause is the source, not the network. */
async function checkoutOrClassify(workspace: string, dependent: Dependent, runGit: Git): Promise<string> {
  try {
    return await checkout(workspace, dependent, runGit);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (unreachableRepo.test(message)) throw new DependentSetupError('unavailable', `Repository is not publicly readable: ${message}`);
    if (uncheckoutable.test(message) && !transientNetwork.test(message)) {
      throw new DependentSetupError('unavailable', `Repository cannot be checked out on this host: ${message}`);
    }
    throw error;
  }
}

// Local caches that would let a trial reuse results or bundles made with the previous library version.
const purgeCaches = `find /work -name .git -prune -o -type d \\( -name .wireit -o -path '*/.turbo/cache' -o -path '*/.nx/cache' -o -path '*/node_modules/.cache' -o -path '*/node_modules/.vite' \\) -prune -exec rm -rf {} +`;

/** True when a task runner reported that it only replayed earlier results instead of running anything. */
export function replayedFromCache(lines: readonly string[]): boolean {
  return lines.some((line) => /FULL TURBO|\bRan 0 scripts and skipped [1-9]/.test(stripColours(line)));
}

/** Folder name for a dependent's checkout and logs. */
export function workName(npmName: string): string {
  const hash = createHash('sha256').update(npmName).digest('hex').slice(0, 12);
  return `${npmName.replace(/[^a-z0-9._-]/g, '-').slice(0, 70)}-${hash}`;
}

/** Where a run keeps its host checkout of a dependent. */
export function dependentCheckout(config: Config, runId: string, npmName: string): string {
  return resolve(runPath(config.paths.stateDir, runId, 'work', workName(npmName)));
}

type WorkspaceOptions = { config: Config; runId: string; dependent: Dependent; sandbox: SandboxRunner; runGit?: Git };

function dependentWorkspace({ config, runId, dependent, sandbox, runGit = git }: WorkspaceOptions, existing?: string) {
  const name = workName(dependent.npmName);
  const workspace = dependentCheckout(config, runId, dependent.npmName);
  const cwd = dependent.subdirectory ?? '.';
  const volume = existing ?? workspaceVolume(runId, workspace);
  let seeded = existing !== undefined;
  const testTimeout = dependent.testTimeoutSeconds ?? config.runner.testTimeoutSeconds;
  // Fail loudly when the image lacks the requested version instead of testing on the wrong one.
  const selectNode = dependent.nodeMajor === undefined ? '' : `test -x /opt/node${dependent.nodeMajor}/bin/node; export PATH="/opt/node${dependent.nodeMajor}/bin:$PATH"\n`;
  // Windows checkouts lose symlinks and file modes. Restore them from the index on the Linux volume before anything runs.
  const restoreCheckout = `if [[ -d /work/.git ]]; then
  git -C /work config core.symlinks true; git -C /work config core.filemode true; git -C /work reset --hard --quiet
fi`;
  const run = (step: string, command: string, directory = cwd, syncPaths: readonly string[] = [],
    timeoutSeconds = testTimeout) => sandbox.run({
    ...(dependent.memoryGb === undefined ? {} : { memoryGb: dependent.memoryGb }),
    workspace, volume, cwd: directory, command: `${selectNode}${seeded ? '' : `${restoreCheckout}\n`}${command}`, timeoutSeconds,
    // Seed once: recopying the checkout would overwrite setup changes and generated files.
    ...(seeded ? { syncPaths } : {}),
    logPath: runPath(config.paths.runsDir, runId, 'jobs', name, `${step}.log`),
  });

  return { volume, run, install, inject };

  async function install(ref?: string): Promise<string> {
    // Windows can hold a killed run's checkout open for a few seconds (EBUSY); retry instead of failing the job.
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 1_000 });
    const commit = await checkoutOrClassify(workspace, ref === undefined ? dependent : { ...dependent, ref }, runGit);
    if (!inside(await realpath(workspace), await realpath(join(workspace, cwd)))) throw new Error('Subdirectory escapes checkout');
    if (dependent.setup?.length) await requirePass('setup', dependent.setup.join('\n'), cwd, undefined, 'install-failed');
    await requirePass('install', installCommand(cwd, dependent.sparse === true), '.', undefined, 'install-failed');
    return commit;
  }

  async function requirePass(step: string, command: string, directory?: string, syncPaths?: readonly string[],
    failure?: 'install-failed'): Promise<void> {
    const outcome = await run(step, command, directory, syncPaths, dependent.buildTimeoutSeconds ?? config.runner.buildTimeoutSeconds);
    if (outcome.status === 'pass') { seeded = true; return; }
    const detail = `${step}: ${outcome.status}\n${outcome.logTail.join('\n')}`;
    if (outcome.status === 'timeout') throw new DependentSetupError('timeout', detail);
    if (outcome.status === 'fail' && outcome.exitCode === NOT_A_DEPENDENT_EXIT && step.startsWith('inject-')) {
      throw new DependentSetupError('not-a-dependent', detail);
    }
    // A failed install that still shows network trouble after in-script retries is the machine's problem, not the dependent's.
    const tail = outcome.logTail.join('\n');
    if (outcome.status === 'fail' && failure && !transientNetwork.test(tail) && !machineFault.test(tail)) {
      throw new DependentSetupError(failure, detail);
    }
    throw new Error(detail);
  }

  async function inject(step: string, tarball: string): Promise<void> {
    const staging = await mkdtemp(join(workspace, '.blastradius-'));
    try {
      await copyFile(new URL('./injector.js', import.meta.url), join(staging, 'injector.mjs'));
      await copyFile(tarball, join(staging, 'library.tgz'));
      const folder = basename(staging);
      const assets = posix.join('/work', folder);
      // Leave nothing of ours in the dependent: a stray injector.mjs fails its linter and looks like a broken baseline.
      await requirePass(`inject-${step}`, `trap ${shellQuote(`rm -rf -- ${shellQuote(assets)}`)} EXIT\nnode ${shellQuote(`${assets}/injector.mjs`)} /work ${shellQuote(config.target.npmName)} ${shellQuote(`${assets}/library.tgz`)}\n${purgeCaches}`, '.', [folder]);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }
}

export async function runDependent(options: WorkspaceOptions & {
  log: RunLog; tarballs: Record<'baseline' | 'candidate', string>; retainInstall?: boolean;
}): Promise<DependentResult> {
  const { log, dependent, sandbox, tarballs, config, runId, retainInstall } = options;
  const workspace = dependentWorkspace(options);
  const result: DependentResult = { npmName: dependent.npmName, commit: null, baseline: [], candidate: [], verdict: 'infra-error' };
  const event = (event: string, detail?: string) => log.append({ agent: 'runner', phase: 'matrix', item: dependent.npmName, event, detail });
  if (dependent.weeklyDownloads !== undefined) result.weeklyDownloads = dependent.weeklyDownloads;
  let retained = false;
  event('job.started');
  try {
    result.commit = await workspace.install();
    event('install.done');
    await trial('baseline', true);
    // One failing baseline run can be the machine (a network test under load); baseline-broken must fail twice.
    if (result.baseline[0]?.status === 'fail') await trial('baseline', false);
    await trial('candidate', true);
    const [firstCandidate] = result.candidate;
    if (result.baseline[0]?.status === 'fail' && firstCandidate?.exitCode === BUILD_FAILED_EXIT && firstCandidate.status === 'fail') {
      // The baseline built twice and only its tests fail, so repeat the candidate to confirm that its build is what broke.
      for (let i = 0; i < config.runner.flakeReruns; i++) await trial('candidate', false);
    }
    if (result.baseline[0]?.status === 'pass' && result.candidate[0]?.status === 'fail') {
      for (let i = 0; i < config.runner.flakeReruns; i++) await trial('candidate', false);
      await trial('baseline', true);
      // One slow or networked test must not hide a break the candidate shows every time: a third baseline run decides.
      if (result.baseline.at(-1)?.status === 'fail' && result.candidate.every(({ status }) => status === 'fail')) await trial('baseline', false);
    }
    const buildDecides = buildBreak(result.baseline, result.candidate);
    if (buildDecides && result.baseline.some(({ status }) => status === 'fail')) result.buildOnly = true;
    result.verdict = buildDecides ? 'newly-broken'
      : classifyVerdict(result.baseline.map(({ status }) => status), result.candidate.map(({ status }) => status));
    if (retainInstall && ['newly-broken', 'compatible'].includes(result.verdict)) {
      await saveInstall(config, runId, dependent, { commit: result.commit, volume: workspace.volume, buildOnly: result.buildOnly });
      retained = true;
    }
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
    if (error instanceof DependentSetupError) result.verdict = error.verdict;
    else if (/^(?:baseline|candidate)-\d+: timeout$/.test(result.error)) result.verdict = 'timeout';
  } finally {
    if (!retained) await sandbox.removeVolume(workspace.volume);
  }
  event('verdict', result.verdict);
  return result;

  async function trial(version: 'baseline' | 'candidate', inject: boolean): Promise<void> {
    const attempts = result[version];
    const step = `${version}-${attempts.length + 1}`;
    if (inject) await workspace.inject(step, tarballs[version]);
    const outcome = await workspace.run(step, testCommandFor(dependent));
    // A replayed result says nothing about the injected library, so it must never count as a pass.
    if (inject && outcome.status === 'pass' && replayedFromCache(outcome.logTail)) throw new Error(`${step}: replayed cached results`);
    attempts.push(outcome);
    event(`${version}.${outcome.status === 'pass' ? 'pass' : 'fail'}`, `${outcome.status} (${outcome.durationMs}ms)`);
    if (outcome.status === 'timeout' || outcome.status === 'infra-error') throw new Error(`${step}: ${outcome.status}`);
  }
}

function installPath(config: Config, runId: string, dependent: Dependent) {
  return runPath(config.paths.stateDir, runId, 'installs', `${workName(dependent.npmName)}.json`);
}

type SavedInstall = { commit: string; volume: string; buildOnly?: true | undefined };

function saveInstall(config: Config, runId: string, dependent: Dependent, saved: SavedInstall) {
  return writeJsonAtomic(installPath(config, runId, dependent), saved);
}

export async function retestDependent(options: WorkspaceOptions & {
  commit: string; tarball: string; step: string;
}): Promise<SandboxResult> {
  const { config, runId, dependent, sandbox, commit, tarball, step } = options;
  const saved = await readJson<SavedInstall>(installPath(config, runId, dependent));
  const existing = saved?.commit === commit && (!sandbox.hasVolume || await sandbox.hasVolume(saved.volume)) ? saved.volume : undefined;
  const workspace = dependentWorkspace(options, existing);
  if (!existing) {
    try {
      if (await workspace.install(commit) !== commit) throw new Error('Dependent checkout did not match the matrix commit');
      await saveInstall(config, runId, dependent, { commit, volume: workspace.volume, buildOnly: saved?.buildOnly });
    } catch (error) {
      await sandbox.removeVolume(workspace.volume);
      throw error;
    }
  }
  await workspace.inject(step, tarball);
  const outcome = await workspace.run(step, testCommandFor(dependent));
  // Its tests fail on the baseline too, so for this dependent a completed build is the pass being checked.
  const built = saved?.buildOnly && outcome.status === 'fail' && outcome.exitCode !== BUILD_FAILED_EXIT;
  return built ? { ...outcome, status: 'pass' } : outcome;
}
