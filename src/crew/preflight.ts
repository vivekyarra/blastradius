import type { Config } from '../config.js';
import { libraryPacker } from '../library/packer.js';
import { runDependent, type Verdict } from '../runner/dependent.js';
import { dockerSandbox, pruneRunVolumes } from '../runner/docker.js';
import { RunLog } from '../state/run-log.js';
import { comparison, type NightPlan } from './night-runs.js';

export type PreflightRow = { npmName: string; ready: boolean; verdict: Verdict; reason: string };
type Services = { run?: typeof runDependent; pack?: (config: Config, runId: string, ref: string) => Promise<string>; prune?: typeof pruneRunVolumes; print?: (line: string) => void };

const packAt = async (config: Config, runId: string, ref: string) =>
  (await libraryPacker(config, runId, dockerSandbox(runId, config.runner.dockerImage, undefined, config.runner.cpus)).packAt(ref)).tarball;

/**
 * Install every dependent and run its tests on the baseline only, before a long night starts. Setup problems show up
 * here in minutes instead of hours into the run. Nothing is judged and nothing is published.
 */
export async function preflight(config: Config, runId: string, { run = runDependent, pack = packAt, prune = pruneRunVolumes, print = console.log }: Services = {}) {
  const count = config.targets?.length ?? 1;
  const plan: NightPlan = { ids: Array.from({ length: count }, (_, index) => `${runId}-${index + 1}`), config, multi: config.targets !== undefined };
  const report = new Map<string, PreflightRow[]>();
  for (const [index, id] of plan.ids.entries()) {
    const { config: settings } = comparison(plan, id, index, undefined);
    const baseline = await pack(settings, id, settings.target.baselineRef);
    const sandbox = dockerSandbox(id, settings.runner.dockerImage, undefined, settings.runner.cpus);
    const log = new RunLog(settings.paths.runsDir, id);
    const waiting = settings.dependents.filter(({ skip }) => skip === undefined);
    const rows: PreflightRow[] = [];
    await Promise.all(Array.from({ length: settings.runner.parallelism }, async () => {
      for (let dependent = waiting.shift(); dependent; dependent = waiting.shift()) {
        const { npmName } = dependent;
        const { verdict, error } = await run({ config: settings, runId: id, log, sandbox, dependent, tarballs: { baseline, candidate: baseline } });
        // The same version on both sides cannot differ, so anything but compatible is a setup problem or a failing suite.
        const row = { npmName, ready: verdict === 'compatible', verdict, reason: error?.split(/\r?\n/, 1)[0] ?? '' };
        rows.push(row);
        print(`${row.ready ? 'ready  ' : 'PROBLEM'} ${npmName}${row.ready ? '' : `: ${verdict}${row.reason ? ` (${row.reason})` : ''}`}`);
      }
    }));
    await prune(id).catch(() => { /* leftover volumes do not change the answer */ });
    print(`${settings.target.baselineRef} to ${settings.target.candidateRef}: ${rows.filter(({ ready }) => ready).length} of ${rows.length} ready`);
    report.set(id, rows);
  }
  return report;
}
