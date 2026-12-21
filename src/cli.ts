#!/usr/bin/env node
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { loadConfig } from './config.js';
import { readRunLog, renderLogText } from './state/run-log.js';

const help = `Usage: blastradius validate-config [path]
       blastradius log <runId> [--follow]
       blastradius --help

Validate configuration or view a run log using the configured runs directory.`;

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

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    options: { help: { type: 'boolean' }, follow: { type: 'boolean' } },
    allowPositionals: true,
  });
  if (values.help || positionals.length === 0) {
    console.log(help);
    return;
  }

  const [command, path, ...extra] = positionals;
  if (command === 'log' && path !== undefined && extra.length === 0) {
    await printLog(path, values.follow ?? false);
    return;
  }
  if (command !== 'validate-config' || extra.length > 0 || values.follow) {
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
