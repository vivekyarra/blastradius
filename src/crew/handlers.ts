import { bisectPhase } from './bisect.js';
import { fixerPhase } from './fixer.js';
import { heraldPhase } from './herald.js';
import { judgePhase } from './judge.js';
import { matrixPhase } from './matrix.js';
import type { PhaseHandlers } from './pipeline.js';
import { enqueueDependents, npmWeeklyDownloads } from './scout.js';
import { tirionWorker } from './tirion-worker.js';
import { verifyPhase } from './verify.js';

export { summaryPhase } from './herald.js';

export const phaseHandlers: PhaseHandlers = {
  scout: (context) => enqueueDependents(context, npmWeeklyDownloads),
  matrix: matrixPhase(),
  judge: judgePhase(),
  bisect: bisectPhase(),
  fix: fixerPhase(tirionWorker),
  verify: verifyPhase(),
  report: heraldPhase,
};
