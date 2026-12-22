import type { Config } from '../config.js';
import { exists, readJson, writeJsonAtomic } from '../state/atomic.js';
import { readRunLog } from '../state/run-log.js';
import { runPath } from '../state/run-path.js';
import type { ReportRun } from './herald.js';

type SavedConfig = Omit<Config, 'sonar'> & { sonar: Omit<Config['sonar'], 'token'> };
export type SavedRun = { owner: string; config: SavedConfig };
export type NightPlan = { config: SavedConfig; ids: string[]; multi: boolean };
const planPath = (config: Config, id: string) => runPath(config.paths.stateDir, id, 'night.json');
export const configPath = (config: Config, id: string) => runPath(config.paths.stateDir, id, 'night-config.json');

export function saveable(config: Config): SavedConfig {
  const { organization, projectKey, libraryProjectKey } = config.sonar;
  return { ...config, sonar: { organization, projectKey, libraryProjectKey } };
}

const withToken = (config: SavedConfig, token: string | undefined): Config => ({ ...config, sonar: { ...config.sonar, token } });

export async function planNight(config: Config, id: string): Promise<NightPlan> {
  const saved = await readJson<NightPlan>(planPath(config, id));
  if (saved) return saved;
  const child = await readJson<SavedRun>(configPath(config, id));
  if (child) return { ids: [id], config: child.config, multi: false };
  const existing = await exists(runPath(config.paths.stateDir, id)) || readRunLog(config.paths.runsDir, id).some(({ event }) => event === 'run.started');
  const targets = existing ? undefined : config.targets;
  const ids = targets?.map((_, index) => `${id}-target-${index + 1}`) ?? [id];
  const plan = { ids, config: saveable(config), multi: targets !== undefined };
  await writeJsonAtomic(planPath(config, id), plan);
  return plan;
}

export function comparison(plan: NightPlan, runId: string, index: number, token: string | undefined): ReportRun {
  const config = withToken(plan.config, token);
  const target = plan.multi ? config.targets?.[index] ?? config.target : config.target;
  const { dependentRefs } = target;
  const dependents = dependentRefs === undefined ? config.dependents : config.dependents.map((dependent) => {
    const then = dependentRefs[dependent.npmName];
    if (then === undefined) return dependent;
    if (then === null) return { ...dependent, skip: dependent.skip ?? 'did not exist yet when the candidate was released' };
    return { ...dependent, ...(typeof then === 'string' ? { ref: then } : then) };
  });
  return { config: { ...config, dependents, target }, runId };
}

export async function nightRuns(config: Config, id: string): Promise<ReportRun[]> {
  const plan = await readJson<NightPlan>(planPath(config, id));
  const token = config.sonar.token;
  if (plan) return plan.ids.map((runId, index) => comparison(plan, runId, index, token));
  const child = await readJson<SavedRun>(configPath(config, id));
  return [{ config: child ? withToken(child.config, token) : config, runId: id }];
}
