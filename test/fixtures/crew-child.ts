import { runCrew } from '../../src/crew/pipeline.js';
import { fixtureConfig, fixtureHandlers, leaseVisibilityMs, runId } from './crew.js';

const dir = process.argv[2];
if (!dir) throw new Error('Missing fixture directory');
await runCrew({
  config: await fixtureConfig(dir), runId, handlers: fixtureHandlers(dir, true),
  queueOptions: { now: () => 0, leaseVisibilityMs },
});
