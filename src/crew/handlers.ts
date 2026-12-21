import { artifact, checkpoint, matrixResults } from './artifacts.js';
import { bisectPhase } from './bisect.js';
import { fixerPhase } from './fixer.js';
import { judgePhase } from './judge.js';
import { matrixPhase } from './matrix.js';
import type { PhaseHandlers } from './pipeline.js';
import { scoutPhase } from './scout.js';
import { tirionWorker } from './tirion-worker.js';
import { verifyPhase } from './verify.js';

export const summaryPhase: PhaseHandlers['report'] = async (context) => checkpoint(artifact(context, 'summary.json'), async () => {
  const rows = context.outputs.verify as { verdict: string }[] | undefined;
  return {
    matrix: context.queue.counts(),
    verdicts: matrixResults(context).reduce<Record<string, number>>((counts, { verdict }) => {
      counts[verdict] = (counts[verdict] ?? 0) + 1;
      return counts;
    }, {}),
    clusters: rows?.length ?? 0,
    proven: rows?.filter(({ verdict }) => verdict === 'fix-proven').length ?? 0,
    unproven: rows?.filter(({ verdict }) => verdict === 'fix-unproven').length ?? 0,
  };
});

export const phaseHandlers: PhaseHandlers = {
  scout: scoutPhase,
  matrix: matrixPhase(),
  judge: judgePhase(),
  bisect: bisectPhase(),
  fix: fixerPhase(tirionWorker),
  verify: verifyPhase(),
  report: summaryPhase,
};
