import { libraryPacker } from '../library/packer.js';
import { retestDependent, showsNetworkTrouble } from '../runner/dependent.js';
import { dockerSandbox, type SandboxResult } from '../runner/docker.js';
import { shielded } from '../state/network.js';
import { matrixResults } from './artifacts.js';
import type { PhaseContext } from './pipeline.js';

export type Retest = (dependent: string, sha: string, step: string) => Promise<SandboxResult['status']>;

/** Test one library commit on one dependent, at the commit the matrix used. */
export function dependentRetester(context: PhaseContext): (dependent: string, sha: string, step: string) => Promise<SandboxResult> {
  const { config, runId, network } = context;
  const sandbox = dockerSandbox(runId, config.runner.dockerImage, undefined, config.runner.cpus);
  const packer = libraryPacker(config, runId, sandbox);
  return async (npmName, sha, step) => {
    const dependent = config.dependents.find((entry) => entry.npmName === npmName);
    const pinned = matrixResults(context).find((result) => result.npmName === npmName)?.commit;
    if (!dependent || typeof pinned !== 'string') throw new Error(`Missing matrix checkout for ${npmName}`);
    const { tarball } = await packer.packAt(sha);
    const result = await shielded(network, () => retestDependent({ config, runId, dependent, sandbox, commit: pinned, tarball, step }),
      ({ status, logTail }) => status === 'pass' || (status === 'fail' && !showsNetworkTrouble(logTail)));
    const [phase] = step.split('-', 1);
    context.log.append({ agent: 'runner', phase: phase === 'bisect' || phase === 'fix' ? phase : 'verify',
      event: 'retest.executed', item: npmName, detail: result.status });
    return result;
  };
}

export function makeRetest(context: PhaseContext): Retest {
  const retest = dependentRetester(context);
  return async (...args) => (await retest(...args)).status;
}
