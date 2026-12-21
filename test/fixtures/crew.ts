import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../../src/config.js';
import type { Phase, PhaseHandlers } from '../../src/crew/pipeline.js';

export const runId = 'pull-the-plug';
export const leaseVisibilityMs = 1_000;

export async function fixtureConfig(dir: string) {
  const config = await loadConfig(fileURLToPath(new URL('../../../blastradius.config.json', import.meta.url)));
  return { ...config, paths: { runsDir: join(dir, 'runs'), stateDir: join(dir, 'state') } };
}

export function fixtureHandlers(dir: string, hangs = false): PhaseHandlers {
  const effect = (name: string) => appendFile(join(dir, 'effects.txt'), `${name}\n`, { flush: true });
  const phase = (name: Phase, previous?: Phase): PhaseHandlers[Phase] => async ({ outputs }) => {
    await effect(name);
    return previous ? `${outputs[previous]}:${name}` : name;
  };
  return {
    scout: phase('scout'),
    async matrix({ queue, outputs }) {
      for (let job = 1; job <= 5; job++) queue.enqueueOnce(`job-${job}`, { job });
      for (let lease = queue.lease(); lease !== undefined; lease = queue.lease()) {
        const { idempotencyKey } = lease.item;
        await effect(idempotencyKey);
        if (hangs && idempotencyKey === 'job-3') await new Promise(() => setInterval(() => {}, 1_000));
        await queue.complete(lease, { ok: true });
      }
      return `${outputs.scout}:matrix`;
    },
    judge: phase('judge', 'matrix'),
    bisect: phase('bisect', 'judge'),
    fix: phase('fix', 'bisect'),
    verify: phase('verify', 'fix'),
    report: phase('report', 'verify'),
  };
}
