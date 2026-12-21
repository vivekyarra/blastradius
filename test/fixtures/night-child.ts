import { runNight } from '../../src/crew/night.js';
import { runCrew } from '../../src/crew/pipeline.js';
import { fixtureConfig } from './crew.js';

const [, , dir, runId] = process.argv;
if (!dir || !runId) throw new Error('Expected fixture directory and run ID');
const config = await fixtureConfig(dir);
config.dependents = [];
// Windows terminates the process without delivering POSIX SIGTERM to Node.
// Exercise the registered Node handler via IPC on that platform.
process.on('message', (message) => { if (message === 'SIGTERM') process.emit('SIGTERM', 'SIGTERM'); });
await runNight({ config, runId, print() {}, crew: (options) => runCrew({ ...options, handlers: {
  async matrix() {
    process.send?.('matrix');
    await new Promise(() => {});
    return null;
  },
} }) });
