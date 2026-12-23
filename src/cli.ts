#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { DEFAULT_CONFIG_PATH, loadConfig } from './config.js';
import { nightRuns } from './crew/night-runs.js';
import { scoutDependents, writeScoutConfig } from './crew/scout.js';
import { renderTimeline } from './crew/timeline.js';
import { libraryPacker } from './library/packer.js';
import { dockerSandbox, pruneRunVolumes } from './runner/docker.js';
import { RunLog, readRunLog, renderLogText } from './state/run-log.js';

const help = `Usage: blastradius validate-config [path]
       blastradius log <runId> [--follow] [--config path]
       blastradius scout --limit N
       blastradius preflight [--config path]
       blastradius night [--run-id <id>] [--config path] [--hours N]
       blastradius status <runId> [--config path]
       blastradius report <runId> [--discord] [--config path]
       blastradius timeline <runId> [--config path]
       blastradius cleanup <runId>
       blastradius --help

Run downstream compatibility checks, inspect progress, or regenerate a morning report.`;

async function printLog(runId: string, follow: boolean, configPath?: string): Promise<void> {
  const config = await loadConfig(configPath);
  const seq = new Map<string, number>();
  do {
    const runs = await nightRuns(config, runId);
    for (const run of runs) {
      const entries = readRunLog(run.config.paths.runsDir, run.runId).filter((entry) => entry.seq > (seq.get(run.runId) ?? 0));
      const last = entries.at(-1);
      if (last) {
        console.log(runs.length > 1 || run.runId !== runId ? `${run.runId}:\n${renderLogText(entries)}` : renderLogText(entries));
        seq.set(run.runId, last.seq);
      }
    }
    if (follow) await delay(250);
  } while (follow);
}

async function scout(limit: number): Promise<void> {
  const config = await loadConfig();
  const runId = `scout-${randomUUID()}`;
  const log = new RunLog(config.paths.runsDir, runId);
  const versionAt = (ref: string) => libraryPacker(config, runId, dockerSandbox(runId)).versionAt(ref);
  const found = await scoutDependents({ config, log, limit, versionAt });
  await writeScoutConfig(DEFAULT_CONFIG_PATH, config, found);
  console.log(`Added ${found.length} dependents to ${DEFAULT_CONFIG_PATH}; decision log: ${runId}`);
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    options: { help: { type: 'boolean' }, follow: { type: 'boolean' }, discord: { type: 'boolean' }, limit: { type: 'string' },
      'run-id': { type: 'string' }, config: { type: 'string' }, hours: { type: 'string' } },
    allowPositionals: true,
  });
  if (values.help || positionals.length === 0) {
    console.log(help);
    return;
  }

  const [command, path, ...extra] = positionals;
  if (extra.length || (command !== 'log' && values.follow !== undefined) ||
      (command !== 'scout' && values.limit !== undefined) || (command !== 'report' && values.discord !== undefined) ||
      (command !== 'night' && (values['run-id'] !== undefined || values.hours !== undefined)) ||
      (values.config !== undefined && !['night', 'preflight', 'status', 'log', 'report', 'timeline'].includes(command ?? ''))) throw new Error(help);
  if (command === 'night' && path === undefined) {
    const { runNight } = await import('./crew/night.js');
    const hours = values.hours === undefined ? undefined : Number(values.hours);
    const { NetworkGuard } = await import('./state/network.js');
    await runNight({ config: await loadConfig(values.config), network: new NetworkGuard(), ...(hours === undefined ? {} : { hours }),
      ...(values['run-id'] === undefined ? {} : { runId: values['run-id'] }) });
    return;
  }
  if (command === 'preflight' && path === undefined) {
    const { preflight } = await import('./crew/preflight.js');
    const rows = [...(await preflight(await loadConfig(values.config), `preflight-${Date.now()}`)).values()].flat();
    if (rows.some(({ ready }) => !ready)) process.exitCode = 1;
    return;
  }
  if (command === 'status' && path !== undefined) {
    const { nightStatus } = await import('./crew/night.js');
    console.log(await nightStatus(await loadConfig(values.config), path));
    return;
  }
  if (command === 'report' && path !== undefined) {
    const { generateReport } = await import('./crew/herald.js');
    const { postReport, webhookUrl } = await import('./crew/discord.js');
    const url = values.discord ? webhookUrl(process.env.DISCORD_WEBHOOK_URL) : undefined;
    if (values.discord && !url) throw new Error('Set DISCORD_WEBHOOK_URL to send the report to Discord');
    const runs = await nightRuns(await loadConfig(values.config), path);
    for (const run of runs) {
      if (run.runId !== path && !readRunLog(run.config.paths.runsDir, run.runId).length) {
        console.log(`${run.runId}: no run evidence yet`);
        continue;
      }
      const { terminal, digest, htmlPath } = await generateReport(run);
      console.log(terminal);
      if (url) {
        await postReport(digest, htmlPath, url);
        console.log(`${run.runId}: sent to Discord`);
      }
    }
    return;
  }
  if (command === 'scout' && path === undefined && /^\d+$/.test(values.limit ?? '')) {
    const limit = Number(values.limit);
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error(help);
    await scout(limit);
    return;
  }
  if (command === 'log' && path !== undefined) {
    await printLog(path, values.follow ?? false, values.config);
    return;
  }
  if (command === 'timeline' && path !== undefined) {
    const runs = await nightRuns(await loadConfig(values.config), path);
    console.log(renderTimeline(runs.flatMap((run) => readRunLog(run.config.paths.runsDir, run.runId))));
    return;
  }
  if (command === 'cleanup' && path !== undefined) {
    await pruneRunVolumes(path);
    return;
  }
  if (command !== 'validate-config') {
    throw new Error(help);
  }

  const { target, dependents } = await loadConfig(path);
  console.log(`Valid config: ${target.npmName} (${target.baselineRef} -> ${target.candidateRef}), ${dependents.length} dependents`);
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
