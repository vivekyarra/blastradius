import type { Config } from '../config.js';
import type { PackedLibrary } from '../library/packer.js';
import type { DependentResult } from '../runner/dependent.js';
import { readJson, writeJsonAtomic } from '../state/atomic.js';
import { runPath } from '../state/run-path.js';
import type { PhaseContext } from './pipeline.js';

export function artifact({ config, runId }: Pick<PhaseContext, 'config' | 'runId'>, ...parts: string[]): string {
  return runPath(config.paths.runsDir, runId, ...parts);
}

export async function checkpoint<T>(path: string, perform: () => Promise<T>): Promise<T> {
  const saved = await readJson<T>(path);
  if (saved !== undefined) return saved;
  const result = await perform();
  await writeJsonAtomic(path, result, 2);
  return result;
}

export function matrixResults({ queue }: PhaseContext): DependentResult[] {
  // Only the matrix writes these queue results.
  return queue.results() as DependentResult[];
}

export async function builds(config: Config, runId: string) {
  const saved = await readJson<Record<'baseline' | 'candidate', PackedLibrary>>(
    runPath(config.paths.stateDir, runId, 'matrix-builds.json'));
  if (!saved) throw new Error('Matrix did not pin baseline and candidate commits');
  return saved;
}
