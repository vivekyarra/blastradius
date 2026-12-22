import type { JsonValue } from '@future-agi/omega-core';
import { dependentSchema } from '../config.js';
import { libraryPacker, type PackedLibrary } from '../library/packer.js';
import { networkSuspect, runDependent } from '../runner/dependent.js';
import { dockerSandbox } from '../runner/docker.js';
import { readJson, writeJsonAtomic } from '../state/atomic.js';
import { shielded } from '../state/network.js';
import { runPath } from '../state/run-path.js';
import type { PhaseHandlers } from './pipeline.js';

type MakePacker = (...args: Parameters<typeof libraryPacker>) => Pick<ReturnType<typeof libraryPacker>, 'packAt'>;

/** True for the first infra-error of a job, so it gets exactly one more attempt before the verdict sticks. */
export function shouldRetryInfra(result: JsonValue, attempts: number): boolean {
  const verdict = typeof result === 'object' && result !== null && !Array.isArray(result) ? result.verdict : undefined;
  return verdict === 'infra-error' && attempts === 0;
}

export function matrixPhase(run = runDependent, makeSandbox = dockerSandbox, makePacker: MakePacker = libraryPacker): PhaseHandlers['matrix'] {
  return async ({ config, runId, log, queue, network }) => {
    const parallelism = Math.min(config.runner.parallelism, queue.pending().length);
    if (parallelism === 0) return queue.counts();
    const sandbox = makeSandbox(runId, config.runner.dockerImage, undefined, config.runner.cpus);
    const selectionPath = runPath(config.paths.stateDir, runId, 'matrix-builds.json');
    const { baseline, candidate } = await readJson<Record<'baseline' | 'candidate', PackedLibrary>>(selectionPath) ?? await selectBuilds();
    const tarballs = { baseline: baseline.tarball, candidate: candidate.tarball };
    let stopped = false;
    const workers = await Promise.allSettled(Array.from({ length: parallelism }, worker));
    const failure = workers.find((worker) => worker.status === 'rejected');
    if (failure) throw failure.reason;
    return queue.counts();

    async function selectBuilds() {
      const packer = makePacker(config, runId, sandbox);
      const baseline = await packer.packAt(config.target.baselineRef);
      const candidate = await packer.packAt(config.target.candidateRef);
      // Persist resolved commits before leasing jobs so movable refs cannot change a resumed matrix.
      const selection = { baseline, candidate };
      await writeJsonAtomic(selectionPath, selection);
      return selection;
    }

    async function worker(): Promise<void> {
      while (!stopped) {
        const lease = queue.lease();
        if (lease === undefined) return;
        let renewalError: unknown;
        const heartbeat = setInterval(() => {
          try {
            queue.renew(lease);
          } catch (error) {
            renewalError = error;
            stopped = true;
          }
        }, queue.renewEveryMs);
        let result: JsonValue;
        try {
          const dependent = dependentSchema.parse(lease.item.payload);
          // A decisive result with no sign of network trouble stands, even if the connection dropped meanwhile.
          result = await shielded(network, () => run({ config, runId, log, sandbox, tarballs, dependent, retainInstall: true }),
            (outcome) => !networkSuspect(outcome));
        } catch (error) {
          if (renewalError !== undefined) throw renewalError;
          const item = queue.fail(lease, error);
          log.append({ agent: 'runner', phase: 'matrix', item: item.idempotencyKey,
            event: item.state === 'dead' ? 'job.dead-lettered' : 'job.failed' });
          continue;
        } finally {
          clearInterval(heartbeat);
        }
        if (renewalError !== undefined) throw renewalError;
        if (shouldRetryInfra(result, lease.item.attempts)) {
          // One retry for infrastructure noise (a killed container, a locked folder) before it counts as a verdict.
          queue.fail(lease, new Error('infra-error; retrying once'));
          log.append({ agent: 'runner', phase: 'matrix', item: lease.item.idempotencyKey, event: 'job.retried', detail: 'infra-error' });
          continue;
        }
        await queue.complete(lease, result);
      }
    }
  };
}
