import type { DependentResult } from '../runner/dependent.js';
import type { LogEntry } from '../state/run-log.js';
import type { FixAttempt } from './fixer.js';
import { lastPublished } from './fixer.js';
import type { PullRequest } from './gatekeeper.js';
import type { Verification } from './verify.js';

export type Evidence = {
  results: DependentResult[]; log: LogEntry[]; verify: Verification[];
  attempts: ReadonlyMap<string, FixAttempt[]>; unchanged: ReadonlyMap<string, unknown>;
};
export type BrokenRow = { name: string; before: string; after: string; fixed: string; pr: PullRequest | undefined };

/** Projects that gave a clear answer on both versions. */
export function comparableResults({ results, unchanged }: Pick<Evidence, 'results' | 'unchanged'>): DependentResult[] {
  return results.filter(({ baseline, candidate, verdict, npmName }) => baseline.length > 0 && candidate.length > 0
    && (verdict === 'compatible' || verdict === 'newly-broken' || unchanged.has(npmName)));
}

const fixedText: Record<string, string> = { pass: 'passes', fail: 'still fails' };
const count = (runs: DependentResult['baseline'], status: string) => `${runs.filter((run) => run.status === status).length} of ${runs.length}`;

export function brokenRows(evidence: Evidence): BrokenRow[] {
  return comparableResults(evidence).filter(({ verdict }) => verdict === 'newly-broken').map(({ npmName, baseline, candidate }) => {
    const proof = evidence.verify.find(({ tests }) => tests.some(({ dependent, was }) => dependent === npmName && was === 'newly-broken'));
    const status = proof?.tests.find(({ dependent }) => dependent === npmName)?.status;
    const fixed = status === undefined ? 'not tested' : fixedText[status] ?? 'inconclusive';
    return { name: npmName, before: `passes ${count(baseline, 'pass')}`, after: `fails ${count(candidate, 'fail')}`, fixed,
      pr: (proof && lastPublished(evidence.attempts.get(proof.cluster) ?? [])?.pr) ?? undefined };
  });
}

export function duration(log: readonly LogEntry[]): string {
  const start = log.find(({ event }) => event === 'run.started')?.ts;
  const end = (log.filter(({ event }) => event === 'run.finished').at(-1) ?? log.at(-1))?.ts;
  if (!start || !end) return 'unknown';
  const minutes = Math.round((Date.parse(end) - Date.parse(start)) / 60_000);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** The few numbers a maintainer needs before reading anything else. */
export function tiles(evidence: Evidence): [value: string, label: string][] {
  const { verify, log } = evidence;
  const broken = brokenRows(evidence).length;
  const proven = verify.filter(({ verdict }) => verdict === 'fix-proven').length;
  return [
    [String(broken), broken === 1 ? 'project breaks' : 'projects break'],
    [String(comparableResults(evidence).length), 'projects compared'],
    ...(broken > 0 ? [[`${proven} of ${Math.max(verify.length, proven)}`, 'fixes proven'] as [string, string]] : []),
    [duration(log), 'run time'],
    [String(log.filter(({ event }) => event === 'run.resumed').length), 'restarts'],
  ];
}
