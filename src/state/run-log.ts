import { appendFileSync, mkdirSync, readFileSync, truncateSync } from 'node:fs';
import { dirname } from 'node:path';
import type { JsonValue } from '@future-agi/omega-core';
import { isMissingFile } from './atomic.js';
import { runPath } from './run-path.js';

export type LogAgent = 'scout' | 'runner' | 'judge' | 'bisector' | 'fixer' | 'gatekeeper' | 'herald' | 'crew';

export interface LogEvent {
  agent: LogAgent;
  phase: string;
  event: string;
  item?: string;
  detail?: JsonValue;
}

export interface LogEntry extends LogEvent {
  ts: string;
  runId: string;
  seq: number;
}

function readLog(path: string) {
  let data: Buffer;
  try {
    data = readFileSync(path);
  } catch (error) {
    if (!isMissingFile(error)) throw error;
    return { entries: [], tailBytes: 0, committedBytes: 0 };
  }
  const committedBytes = data.lastIndexOf(0x0a) + 1;
  const entries = data.subarray(0, committedBytes).toString('utf8').split('\n').slice(0, -1)
    .map((line) => JSON.parse(line) as LogEntry);
  return { entries, tailBytes: data.length - committedBytes, committedBytes };
}

export function readRunLog(runsDir: string, runId: string): LogEntry[] {
  return readLog(runPath(runsDir, runId, 'log.jsonl')).entries;
}

/** One writer per run. A newline commits a record; only an uncommitted tail can be removed. */
export class RunLog {
  private readonly entries: LogEntry[];
  get history(): readonly LogEntry[] { return this.entries; }
  private readonly path: string;
  private seq: number;

  constructor(runsDir: string, private readonly runId: string) {
    this.path = runPath(runsDir, runId, 'log.jsonl');
    const { entries, tailBytes, committedBytes } = readLog(this.path);
    this.entries = entries;
    this.seq = entries.at(-1)?.seq ?? 0;
    mkdirSync(dirname(this.path), { recursive: true });
    if (tailBytes > 0) truncateSync(this.path, committedBytes);
  }

  append(event: LogEvent): LogEntry {
    const entry = { ...event, ts: new Date().toISOString(), runId: this.runId, seq: this.seq + 1 };
    appendFileSync(this.path, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', flush: true });
    this.seq = entry.seq;
    this.entries.push(entry);
    return entry;
  }
}

export function renderLogText(entries: readonly LogEntry[]): string {
  return entries.map(({ ts, agent, phase, event, item, detail }) => {
    const fields = [ts.slice(11, 19), agent, phase, event];
    if (item !== undefined) fields.push(item);
    if (detail !== undefined) fields.push(typeof detail === 'string' ? detail : JSON.stringify(detail));
    return fields.map((field) => field.replaceAll('\r', '\\r').replaceAll('\n', '\\n')).join('  ');
  }).join('\n');
}
