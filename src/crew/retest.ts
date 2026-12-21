import { libraryPacker } from '../library/packer.js';
import { retestDependent } from '../runner/dependent.js';
import { dockerSandbox, type SandboxResult } from '../runner/docker.js';
import { matrixResults } from './artifacts.js';
import type { PhaseContext } from './pipeline.js';

export type Retest = (dependent: string, sha: string, step: string) => Promise<SandboxResult['status']>;

export function makeRetest(context: PhaseContext): Retest {
  const { config, runId } = context;
  const sandbox = dockerSandbox(runId, config.runner.dockerImage, undefined, config.runner.cpus);
  const packer = libraryPacker(config, runId, sandbox);
  return async (npmName, sha, step) => {
    const dependent = config.dependents.find((entry) => entry.npmName === npmName);
    const pinned = matrixResults(context).find((result) => result.npmName === npmName)?.commit;
    if (!dependent || typeof pinned !== 'string') throw new Error(`Missing matrix checkout for ${npmName}`);
    const { tarball } = await packer.packAt(sha);
    const { status } = await retestDependent({ config, runId, dependent, sandbox, commit: pinned, tarball, step });
    context.log.append({ agent: 'runner', phase: step.startsWith('bisect-') ? 'bisect' : 'verify',
      event: 'retest.executed', item: npmName, detail: status });
    return status;
  };
}
