import assert from 'node:assert/strict';
import test from 'node:test';
import { renderTimeline } from '../src/crew/timeline.js';
import type { LogEntry } from '../src/state/run-log.js';

const entry = (ts: string, event: string): LogEntry => ({ ts, event, agent: 'crew', phase: 'run', runId: 'demo', seq: 1 });

test('the timeline measures the whole night and its longest silence, whatever order the logs come in', () => {
  const text = renderTimeline([
    entry('2026-12-22T20:00:00.000Z', 'run.started'), entry('2026-12-22T21:05:00.000Z', 'run.finished'),
    entry('2026-12-22T15:00:00.000Z', 'run.started'), entry('2026-12-22T19:57:30.000Z', 'run.resumed'),
    entry('2026-12-22T20:30:00.000Z', 'network.lost'), entry('2026-12-22T17:00:00.000Z', 'heartbeat'),
  ]);
  assert.match(text, /^First log entry .*crew run\.started$/m);
  assert.match(text, /^Last log entry .*crew run\.finished$/m);
  assert.match(text, /^Total time +6 h 5 min$/m);
  assert.match(text, /^Log entries +6$/m);
  assert.match(text, /^Longest gap +177\.5 min$/m);
  assert.match(text, /^Restarts +1$/m);
  assert.match(text, /^Lost connections +1$/m);
});

test('a single entry has no gap, and an unknown run says so', () => {
  assert.match(renderTimeline([entry('2026-12-22T15:00:00.000Z', 'run.started')]), /^Longest gap +0\.0 min$/m);
  assert.equal(renderTimeline([]), 'No log entries for this run.');
});
