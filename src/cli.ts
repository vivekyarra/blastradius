#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { DEFAULT_CONFIG_PATH, loadConfig } from './config.js';
import { scoutDependents, writeScoutConfig } from './crew/scout.js';
import { libraryPacker } from './library/packer.js';
import { dockerSandbox, pruneRunVolumes } from './runner/docker.js';
import { RunLog, readRunLog, renderLogText } from './state/run-log.js';

const help = `Usage: blastradius validate-config [path]
       blastradius log <runId> [--follow]
       blastradius scout --limit N
       blastradius cleanup <runId>
       blastradius --help

Validate configuration, discover dependents, view a run log, or clean up its Docker volumes.`;

async function printLog(runId: string, follow: boolean): Promise<void> {
  const { paths } = await loadConfig();
  let seq = 0;
  do {
    const entries = readRunLog(paths.runsDir, runId).filter((entry) => entry.seq > seq);
    const last = entries.at(-1);
    if (last !== undefined) {
      console.log(renderLogText(entries));
      seq = last.seq;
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
    options: { help: { type: 'boolean' }, follow: { type: 'boolean' }, limit: { type: 'string' } },
    allowPositionals: true,
  });
  if (values.help || positionals.length === 0) {
    console.log(help);
    return;
  }

  const [command, path, ...extra] = positionals;
  if (command === 'scout' && path === undefined && !values.follow && /^\d+$/.test(values.limit ?? '')) {
    const limit = Number(values.limit);
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error(help);
    await scout(limit);
    return;
  }
  if (command === 'log' && path !== undefined && extra.length === 0 && values.limit === undefined) {
    await printLog(path, values.follow ?? false);
    return;
  }
  if (command === 'cleanup' && path !== undefined && extra.length === 0 && !values.follow && values.limit === undefined) {
    await pruneRunVolumes(path);
    return;
  }
  if (command !== 'validate-config' || extra.length > 0 || values.follow || values.limit !== undefined) {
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
