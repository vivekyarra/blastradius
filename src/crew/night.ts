import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import type { Config } from '../config.js';
import { exists, readJson, writeJsonAtomic } from '../state/atomic.js';
import { readQueueCounts, type JobQueue } from '../state/job-queue.js';
import { readRunLog, renderLogText, RunLog, type LogEntry } from '../state/run-log.js';
import type { NetworkGuard } from '../state/network.js';
import { runPath } from '../state/run-path.js';
import { redact } from './agents.js';
import { generateReport } from './herald.js';
import { comparison, configPath, nightRuns, planNight, saveable, saveTarget, type SavedRun } from './night-runs.js';
import { runCrew } from './pipeline.js';
import { pruneRunVolumes } from '../runner/docker.js';

const heartbeatMs = 5 * 60_000;
const maxTimerMs = 2 ** 31 - 1;
const finished = (entries: readonly LogEntry[]) => entries.some(({ event }) => event === 'run.finished');

export function currentPhase(entries: readonly LogEntry[]): string {
  if (finished(entries)) return 'complete';
  return entries.filter(({ event }) => event === 'started' || event === 'phase.failed').at(-1)?.phase ?? 'not started';
}

export async function nightStatus(config: Config, id: string): Promise<string> {
  const runs = await nightRuns(config, id);
  return runs.map(({ config: { paths }, runId }) => {
    const entries = readRunLog(paths.runsDir, runId);
    const counts = readQueueCounts(paths.stateDir, runId);
    return [`${runId}: phase ${currentPhase(entries)}`, `Queue: ${Object.entries(counts).map(([key, count]) => `${key}=${count}`).join(' ')}`,
      renderLogText(entries.slice(-10))].filter(Boolean).join('\n');
  }).join('\n\n');
}

type NightOptions = { config: Config; runId?: string; hours?: number; print?: (text: string) => void; crew?: typeof runCrew;
  prune?: (runId: string) => Promise<void>; network?: NetworkGuard };

export async function runNight({ config, runId = `night-${randomUUID()}`, hours, print = console.log, crew = runCrew,
  prune = pruneRunVolumes, network }: NightOptions) {
  const timeMs = hours === undefined ? undefined : hours * 3_600_000;
  if (timeMs !== undefined && (!Number.isFinite(timeMs) || timeMs < 1 || timeMs > maxTimerMs)) {
    throw new Error('--hours must specify a positive time within the timer limit');
  }
  runPath(config.paths.runsDir, runId);
  let active: { runId: string; log: RunLog; queue?: JobQueue | undefined } | undefined;
  function stop(reason: string, code: number): never {
    const log = active?.log ?? new RunLog(config.paths.runsDir, runId);
    log.append({ agent: 'crew', phase: currentPhase(log.history), event: 'run.interrupted', detail: reason });
    process.exit(code);
  }
  const sigint = () => stop('SIGINT', 130);
  const sigterm = () => stop('SIGTERM', 143);
  process.once('SIGINT', sigint);
  process.once('SIGTERM', sigterm);
  const deadline = timeMs === undefined ? undefined : setTimeout(() => stop('night time limit reached', 124), timeMs);
  const heartbeat = setInterval(() => {
    if (!active) return;
    const { log, queue, runId } = active;
    log.append({ agent: 'crew', phase: currentPhase(log.history), event: 'heartbeat',
      detail: queue?.counts() ?? readQueueCounts(config.paths.stateDir, runId) });
  }, heartbeatMs);
  // A finished comparison no longer needs its retained installs; free the disk before the next one starts.
  async function reclaim(runsDir: string, id: string) {
    if (!finished(readRunLog(runsDir, id))) return;
    const log = new RunLog(runsDir, id);
    try {
      // Checkouts first: they are as large as the volumes, and a slow Docker must not leave them behind. Results live in runsDir.
      await rm(runPath(config.paths.stateDir, id, 'work'), { recursive: true, force: true, maxRetries: 5, retryDelay: 1_000 });
      await prune(id);
      log.append({ agent: 'crew', phase: 'report', event: 'volumes.pruned' });
    } catch (error) {
      log.append({ agent: 'crew', phase: 'report', event: 'volumes.kept', detail: redact(error instanceof Error ? error.message : 'prune failed') });
    }
  }
  try {
    print(`Night ${runId}`);
    const plan = await planNight(config, runId);
    const failures = new Set<string>();
    for (const [index, id] of plan.ids.entries()) {
      const run = comparison(plan, id, index, config.sonar.token);
      const path = configPath(config, id);
      if (id !== runId) {
        const saved = await readJson<SavedRun>(path);
        if (saved ? saved.owner !== runId : await exists(runPath(config.paths.stateDir, id))) {
          throw new Error(`Sub-run ${id} already belongs to another run`);
        }
        if (!saved) await writeJsonAtomic(path, { owner: runId, config: saveable(run.config) } satisfies SavedRun);
      }
      const entries = readRunLog(run.config.paths.runsDir, id);
      if (finished(entries)) { print(`${id}: already finished; skipped`); continue; }
      await saveTarget(run);
      print(`${id}: ${run.config.target.baselineRef} → ${run.config.target.candidateRef}`);
      try {
        await crew({ ...run, network, observe: (log, queue) => { active = { runId: id, log, queue }; } });
      } catch (error) {
        failures.add(id);
        print(`${id}: ${redact(error instanceof Error ? error.message : 'crew failed').split(/\r?\n/, 1)[0]}`);
      }
      try {
        if (readRunLog(run.config.paths.runsDir, id).length) print((await generateReport(run)).terminal);
      } catch (error) {
        failures.add(id);
        const detail = redact(error instanceof Error ? error.message : 'report failed').split(/\r?\n/, 1)[0];
        active?.log.append({ agent: 'herald', phase: 'report', event: 'phase.failed', detail });
        print(`${id}: could not render report: ${detail}`);
      } finally { active = undefined; }
      await reclaim(run.config.paths.runsDir, id);
    }
    if (failures.size) throw new Error(`Unfinished comparisons or reports: ${[...failures].join(', ')}`);
    return runId;
  } finally {
    clearInterval(heartbeat);
    clearTimeout(deadline);
    process.removeListener('SIGINT', sigint);
    process.removeListener('SIGTERM', sigterm);
  }
}
