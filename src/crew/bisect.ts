import type { CommitDetails } from '../library/packer.js';
import { readJson, writeJsonAtomic } from '../state/atomic.js';
import { artifact, checkpoint } from './artifacts.js';
import type { JudgedCluster } from './judge.js';
import type { PhaseHandlers } from './pipeline.js';
import { makeRetest, type Retest } from './retest.js';

type Probe = { sha: string; status: Awaited<ReturnType<Retest>> };
type BisectState = { probes: Probe[]; culprit?: CommitDetails | null; probeCount?: number; unresolved?: string };
export type BisectedCluster = { cluster: string; culprit: CommitDetails | null; probeCount: number; unresolved?: string };

// A first-parent binary search assumes one pass→fail transition. Reject a passing
// candidate rather than reporting a culprit for a failure we cannot reproduce.
export async function bisectCluster({ commits, cluster, path, retest, onProbe }: {
  commits: CommitDetails[]; cluster: Pick<JudgedCluster, 'cluster' | 'fastest'>; path: string;
  retest: Retest; onProbe: (probe: Probe) => void;
}): Promise<BisectedCluster> {
  const state = await readJson<BisectState>(path) ?? { probes: [] };
  if (state.culprit === undefined) {
    let good = -1;
    let bad = commits.length - 1;
    const candidate = bad >= 0 ? await probe(bad) : undefined;
    if (candidate === 'fail') {
      while (bad - good > 1) {
        const mid = Math.floor((good + bad) / 2);
        const status = await probe(mid);
        if (status === 'pass') good = mid;
        else if (status === 'fail') bad = mid;
        else break;
      }
      state.culprit = state.unresolved === undefined ? commits[bad] ?? null : null;
    } else {
      state.culprit = null;
      state.unresolved ??= candidate === 'pass' ? 'Candidate did not reproduce the failure' : 'No commits to bisect';
    }
    state.probeCount = state.probes.length;
    await writeJsonAtomic(path, state, 2);
  }
  return { cluster: cluster.cluster, culprit: state.culprit, probeCount: state.probes.length,
    ...(state.unresolved === undefined ? {} : { unresolved: state.unresolved }),
  };

  async function probe(index: number): Promise<Probe['status']> {
    const entry = commits[index];
    if (!entry) throw new Error('Invalid bisect probe index');
    const { sha } = entry;
    const saved = state.probes.find((item) => item.sha === sha);
    if (saved) {
      onProbe(saved);
      return saved.status;
    }
    const status = await retest(cluster.fastest, sha, `bisect-${cluster.cluster}-${sha}`).catch(() => 'infra-error' as const);
    if (status !== 'pass' && status !== 'fail') state.unresolved = `Probe ${sha} did not yield pass or fail (${status})`;
    const result = { sha, status };
    state.probes.push(result);
    await writeJsonAtomic(path, state, 2);
    onProbe(result);
    return status;
  }
}

export function bisectPhase(factory = makeRetest): PhaseHandlers['bisect'] {
  return async (context) => checkpoint(artifact(context, 'bisect.json'), async () => {
    const judged = await readJson<JudgedCluster[]>(artifact(context, 'judge.json')) ?? [];
    const commits = await readJson<CommitDetails[]>(artifact(context, 'judge', 'commits.json')) ?? [];
    const retest = factory(context);
    const output: BisectedCluster[] = [];
    for (const cluster of judged.filter(({ blame }) => blame === 'library-regression')) {
      output.push(await bisectCluster({ commits, cluster, path: artifact(context, 'bisect', `${cluster.cluster}.json`), retest,
        onProbe: ({ sha, status }) => {
          const detail = `${sha} → ${status}`;
          const { log } = context;
          if (!log.history.some((entry) => entry.event === 'probe' && entry.item === cluster.cluster && entry.detail === detail)) {
            log.append({ agent: 'bisector', phase: 'bisect', item: cluster.cluster, event: 'probe', detail });
          }
        },
      }));
    }
    return output;
  });
}
