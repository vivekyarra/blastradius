#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { loadConfig } from './config.js';

const help = `Usage: blastradius validate-config [path]
       blastradius --help

Validate blastradius.config.json, or the configuration at the given path.`;

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    options: { help: { type: 'boolean' } },
    allowPositionals: true,
  });
  if (values.help || positionals.length === 0) {
    console.log(help);
    return;
  }

  const [command, path, ...extra] = positionals;
  if (command !== 'validate-config' || extra.length > 0) {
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
