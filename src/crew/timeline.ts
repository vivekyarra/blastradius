import type { LogEntry } from '../state/run-log.js';

const local = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', timeZoneName: 'short' });
const minutes = (ms: number) => ms / 60_000;

/** How long a night really worked without a break, read from the saved log entries of all its comparisons. */
export function renderTimeline(entries: readonly LogEntry[]): string {
  const sorted = entries.map((entry) => ({ entry, at: Date.parse(entry.ts) })).sort((a, b) => a.at - b.at);
  const first = sorted[0];
  const last = sorted.at(-1);
  if (!first || !last) return 'No log entries for this run.';
  const count = (event: string) => String(entries.filter((entry) => entry.event === event).length);
  const gap = Math.max(0, ...sorted.slice(1).map(({ at }, index) => at - (sorted[index]?.at ?? at)));
  const total = Math.floor(minutes(last.at - first.at));
  const show = ({ entry, at }: typeof first) => `${local.format(at)}  ${entry.agent} ${entry.event}`;
  const rows = [
    ['First log entry', show(first)],
    ['Last log entry', show(last)],
    ['Total time', `${Math.floor(total / 60)} h ${total % 60} min`],
    ['Log entries', String(entries.length)],
    ['Longest gap', `${minutes(gap).toFixed(1)} min`],
    ['Restarts', count('run.resumed')],
    ['Lost connections', count('network.lost')],
  ] as const;
  return rows.map(([name, value]) => `${name.padEnd(18)}${value}`).join('\n');
}
