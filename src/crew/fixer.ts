import type { Config } from '../config.js';
import type { CommitDetails } from '../library/packer.js';
import { readJson, writeJsonAtomic } from '../state/atomic.js';
import { shielded } from '../state/network.js';
import { artifact, builds, checkpoint } from './artifacts.js';
import type { BisectedCluster } from './bisect.js';
import { emptyGate, type GateResult, type PullRequest } from './gatekeeper.js';
import type { JudgedCluster } from './judge.js';
import type { PhaseContext, PhaseHandlers } from './pipeline.js';

export type TirionResult = { session_id: string | null; outcome: string; exit_classification: string; usage: Record<string, number> };
export type FixAttempt = { number: number; tirion: TirionResult; libraryTests: boolean; feedback: string; sha: string | null;
  pr: PullRequest | null; gate: GateResult };
export type FixedCluster = { cluster: string; attempts: FixAttempt[] };
export type FixJob = { context: PhaseContext; cluster: JudgedCluster; culprit: CommitDetails; candidate: string; branch: string };
export type FixWorker = {
  prepare(): Promise<void>;
  head(): Promise<string>;
  prompt(attempt: number, previous: FixAttempt | undefined): Promise<string>;
  tirion(attempt: number, prompt: string): Promise<TirionResult>;
  tests(attempt: number): Promise<{ passed: boolean; feedback: string }>;
  commit(parent: string): Promise<string | null>;
  publish(sha: string, tirion: TirionResult): Promise<PullRequest>;
  /** Test the commit on the dependents the culprit broke. Feedback is empty unless one of them really failed. */
  prove(sha: string, attempt: number): Promise<{ passed: boolean; feedback: string }>;
  gate(pr: PullRequest, sha: string, started: number, waitFrom?: number): Promise<GateResult>;
};

const maxAttempts = 5;
const succeeded = ({ exit_classification, outcome }: TirionResult) =>
  exit_classification === 'success' && /^(?:success|succeeded|completed)$/.test(outcome);

export function fixBranch(runId: string, cluster: string): string {
  return `blastradius/fix-${runId}-${cluster}`;
}

export async function fixCluster(job: FixJob, worker: FixWorker, now = Date.now): Promise<FixedCluster> {
  const { context, cluster: { cluster } } = job;
  const path = (name: string) => artifact(context, 'fixer', `${cluster}-${name}.json`);
  const attempts: FixAttempt[] = [];
  let prepared = false;
  for (let number = 1; number <= maxAttempts; number++) {
    const attempt = await checkpoint(path(`checkpoint${number}`), () => runAttempt(number, attempts.at(-1)));
    attempts.push(attempt);
    if (attempt.gate.gate === 'passed' || (attempt.pr !== null && attempt.gate.gate !== 'failed')) break;
  }
  return { cluster, attempts };

  async function runAttempt(number: number, previous: FixAttempt | undefined): Promise<FixAttempt> {
    if (!prepared) { await worker.prepare(); prepared = true; }
    const parent = await checkpoint(path(`parent${number}`), worker.head);
    const tirion = await checkpoint(path(`attempt${number}`), async () => {
      const prompt = await checkpoint(path(`plan${number}`), () => worker.prompt(number, previous));
      return shielded(context.network, () => worker.tirion(number, prompt), succeeded);
    });
    const attempt: FixAttempt = { number, tirion, libraryTests: false, feedback: '', sha: null, pr: null, gate: emptyGate('unverified') };
    if (!succeeded(tirion)) return attempt;
    const tests = await checkpoint(path(`tests${number}`), () => worker.tests(number));
    attempt.libraryTests = tests.passed;
    attempt.feedback = tests.feedback;
    if (!tests.passed) return attempt;
    attempt.sha = await checkpoint(path(`commit${number}`), () => worker.commit(parent));
    if (!attempt.sha) return { ...attempt, feedback: 'No tracked patch was produced; add the compatibility fix and regression spec.' };
    const sha = attempt.sha;
    // The library's own tests cannot tell whether real callers work again, so ask them before anyone is shown a pull request.
    const proof = await checkpoint(path(`proof${number}`), () => worker.prove(sha, number));
    context.log.append({ agent: 'gatekeeper', phase: 'fix', event: 'dependent-proof', item: cluster, detail: `attempt ${number}: ${proof.passed ? 'passed' : 'failed'}` });
    if (!proof.passed) return { ...attempt, feedback: proof.feedback };
    const started = await checkpoint(path(`publish-start${number}`), async () => now());
    const pr = await checkpoint(path(`pr${number}`), () => worker.publish(sha, tirion));
    attempt.pr = pr;
    attempt.gate = await checkpoint(path(`gate${number}`), () => {
      let waitFrom = started;
      return shielded(context.network, () => { const from = waitFrom; waitFrom = now(); return worker.gate(pr, sha, started, from); },
        ({ gate }) => gate === 'passed' || gate === 'failed');
    });
    context.log.append({ agent: 'gatekeeper', phase: 'fix', event: 'quality-gate', item: cluster, detail: `attempt ${number}: ${attempt.gate.gate}` });
    return attempt;
  }
}

export function fixerPhase(makeWorker: (job: FixJob) => FixWorker,
  pin: (config: Config, runId: string) => ReturnType<typeof builds> = builds): PhaseHandlers['fix'] {
  return async (context) => checkpoint(artifact(context, 'fixer.json'), async () => {
    const judged = await readJson<JudgedCluster[]>(artifact(context, 'judge.json')) ?? [];
    const bisected = await readJson<BisectedCluster[]>(artifact(context, 'bisect.json')) ?? [];
    const output: FixedCluster[] = [];
    for (const { cluster: id, culprit } of bisected) {
      if (!culprit) continue;
      const cluster = judged.find((entry) => entry.cluster === id);
      if (!cluster) throw new Error(`Missing judge evidence for ${id}`);
      const { config, runId } = context;
      const { candidate } = await pin(config, runId);
      const job = { context, cluster, culprit, candidate: candidate.sha, branch: fixBranch(runId, id) };
      output.push(await fixCluster(job, makeWorker(job)));
    }
    return output;
  });
}

export function lastPublished(attempts: FixAttempt[]): FixAttempt | undefined {
  return [...attempts].reverse().find(({ pr }) => pr !== null);
}

export async function saveApprovals(context: PhaseContext, fixes: FixedCluster[]) {
  const approvals = fixes.flatMap(({ cluster, attempts }) => {
    const pr = lastPublished(attempts)?.pr;
    return pr ? [{ pr, cluster, status: 'awaiting-human' }] : [];
  });
  await writeJsonAtomic(artifact(context, 'approvals.json'), approvals, 2);
}
