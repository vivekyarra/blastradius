import { intersects, major, valid, validRange } from 'semver';
import { z } from 'zod';
import { dependentSchema, type Config, type Dependent } from '../config.js';
import { writeJsonAtomic } from '../state/atomic.js';
import type { RunLog } from '../state/run-log.js';
import type { PhaseHandlers } from './pipeline.js';

const userAgent = 'blastradius (+https://github.com/vivekyarra/blastradius)';
const catalog = 'https://packages.ecosyste.ms/api/v1/registries/npmjs.org/packages';
const registry = 'https://registry.npmjs.org';
const pageSchema = z.array(z.object({ name: z.string(), downloads: z.number().nullish() }));
const ranges = z.record(z.string(), z.string()).optional();
const metadata = z.object({
  dependencies: ranges, optionalDependencies: ranges, peerDependencies: ranges,
  scripts: z.object({ test: z.string().optional() }).optional(),
  repository: z.union([z.string(), z.object({ url: z.string().optional(), directory: z.unknown().optional() })]).optional(),
});

export type ScoutFetch = (url: string, init: RequestInit) => Promise<Pick<Response, 'ok' | 'status' | 'json'>>;

function githubRepo(url: string): string | undefined {
  const match = /^(?:(?:git\+)?(?:https?|git):\/\/github\.com\/|(?:git\+)?ssh:\/\/git@github\.com\/|git@github\.com:|github:)([\w.-]+)\/([\w.-]+)\/?$/i.exec(url);
  if (!match) return undefined;
  return `https://github.com/${match[1]}/${match[2]?.replace(/\.git$/i, '')}`;
}

function identify(data: unknown, target: string, baselineMajor: number): { repoUrl: string } | { reason: string } {
  const parsed = metadata.safeParse(data);
  if (!parsed.success) return { reason: 'invalid npm metadata' };
  const pkg = parsed.data;
  const range = pkg.optionalDependencies?.[target] ?? pkg.dependencies?.[target] ?? pkg.peerDependencies?.[target];
  const supported = range === undefined ? null : validRange(range);
  if (supported === null || !intersects(supported, `${baselineMajor}.x`)) return { reason: 'dependency range excludes baseline major' };
  if (!pkg.scripts?.test?.trim() || /no test specified/i.test(pkg.scripts.test)) return { reason: 'no real test script' };
  const repo = pkg.repository;
  if (typeof repo === 'object' && repo.directory !== undefined) return { reason: 'repository subdirectory requires manual setup' };
  const url = githubRepo(typeof repo === 'string' ? repo : repo?.url ?? '');
  return url === undefined ? { reason: 'not a GitHub repository' } : { repoUrl: url };
}

export async function scoutDependents({ config, log, limit, fetch = globalThis.fetch, versionAt }: {
  config: Config; log: RunLog; limit: number; fetch?: ScoutFetch; versionAt?: (ref: string) => Promise<string>;
}): Promise<Dependent[]> {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Scout limit must be a positive integer');
  const ref = config.target.baselineRef;
  const version = valid(ref) ?? valid(await versionAt?.(ref) ?? '');
  if (version === null) throw new Error(`Cannot determine package version for baseline ${ref}`);
  const baselineMajor = major(version);
  const target = config.target.npmName;
  const discovered: Dependent[] = [];
  const seen = new Set(config.dependents.map(({ npmName }) => npmName));
  const decision = (item: string, event: string, detail: string | number) => log.append({ agent: 'scout', phase: 'scout', item, event, detail });
  const get = (url: string) => fetch(url, { headers: { 'User-Agent': userAgent }, signal: AbortSignal.timeout(30_000) });
  for (let page = 1; discovered.length < limit; page++) {
    const response = await get(`${catalog}/${encodeURIComponent(target)}/dependent_packages?per_page=100&page=${page}&sort=downloads&order=desc`);
    if (!response.ok) throw new Error(`Dependent catalog returned HTTP ${response.status} (page ${page})`);
    const list = pageSchema.parse(await response.json());
    // The catalog orders pages globally by monthly downloads; normalize the order within a page as well.
    list.sort((a, b) => (b.downloads ?? 0) - (a.downloads ?? 0) || a.name.localeCompare(b.name));
    for (const { name, downloads } of list) {
      if (seen.has(name)) {
        decision(name, 'dependent.skipped', 'already configured or considered');
        continue;
      }
      if (discovered.length >= limit) {
        decision(name, 'dependent.skipped', 'below discovery limit');
        continue;
      }
      seen.add(name);
      if (!dependentSchema.shape.npmName.safeParse(name).success) {
        decision(name, 'dependent.skipped', 'invalid npm package name');
        continue;
      }
      const response = await get(`${registry}/${encodeURIComponent(name)}/latest`);
      if (response.status === 404) {
        decision(name, 'dependent.skipped', 'not found on npm');
        continue;
      }
      if (!response.ok) throw new Error(`npm metadata for ${name} returned HTTP ${response.status}`);
      const eligible = identify(await response.json(), target, baselineMajor);
      if ('reason' in eligible) decision(name, 'dependent.skipped', eligible.reason);
      else {
        discovered.push({ npmName: name, repoUrl: eligible.repoUrl });
        decision(name, 'dependent.selected', downloads ?? 0);
      }
    }
    if (list.length < 100) break;
  }
  return discovered;
}

export async function writeScoutConfig(path: string, config: Config, discovered: Dependent[]): Promise<void> {
  const entries = new Map<string, Dependent>();
  for (const dependent of [...config.dependents, ...discovered]) {
    if (!entries.has(dependent.npmName)) entries.set(dependent.npmName, dependent);
  }
  const { organization, projectKey, libraryProjectKey } = config.sonar;
  await writeJsonAtomic(path, { ...config, dependents: [...entries.values()], sonar: { organization, projectKey, libraryProjectKey } }, 2);
}

export async function npmWeeklyDownloads(name: string, fetch: ScoutFetch = globalThis.fetch): Promise<number | undefined> {
  try {
    const response = await fetch(`https://api.npmjs.org/downloads/point/last-week/${encodeURIComponent(name)}`,
      { headers: { 'User-Agent': userAgent }, signal: AbortSignal.timeout(5_000) });
    if (response.ok) return z.object({ downloads: z.int().nonnegative() }).safeParse(await response.json()).data?.downloads;
  } catch { /* Download data is optional; a missing count is not zero. */ }
}

export const scoutPhase: PhaseHandlers['scout'] = (context) => enqueueDependents(context);

export async function enqueueDependents({ config, log, queue }: Parameters<PhaseHandlers['scout']>[0],
  lookup?: typeof npmWeeklyDownloads) {
  let enqueued = 0;
  const seen = new Set<string>();
  for (const dependent of config.dependents) {
    const { npmName, skip } = dependent;
    if (seen.has(npmName)) continue;
    seen.add(npmName);
    if (skip !== undefined) {
      log.append({ agent: 'scout', phase: 'scout', item: npmName, event: 'dependent.skipped', detail: skip });
    } else {
      const saved = log.history.find(({ event, item }) => event === 'downloads.weekly' && item === npmName);
      let weekly = dependent.weeklyDownloads;
      if (weekly === undefined && lookup && !saved) {
        weekly = await lookup(npmName);
        log.append({ agent: 'scout', phase: 'scout', event: 'downloads.weekly', item: npmName, detail: weekly ?? null });
      }
      if (typeof saved?.detail === 'number') weekly = saved.detail;
      queue.enqueueOnce(npmName, { ...dependent, ...(weekly === undefined ? {} : { weeklyDownloads: weekly }) });
      enqueued++;
    }
  }
  return { enqueued };
}
