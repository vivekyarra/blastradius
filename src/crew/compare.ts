import { stripColours } from '../text.js';

export type Unchanged = { passed: number; known: number };
type Summary = { passed: number; failed: number; names: Set<string> };

const failedTest = /^(?:FAIL\s|[✕✗×✘]\s|not ok\s|\d+\)\s)/;
const testName = (line: string) => line.replace(/\(?\b\d+(?:\.\d+)?\s?m?s\b\)?/g, '').replace(/^(?:\d+\)|not ok \d+)\s*/, '').replace(/\s+/g, ' ').trim();

/** Read the totals and the names of failing tests that vitest, jest, mocha, ava and node:test print. */
export function testSummary(log: string): Summary {
  const lines = stripColours(log).split(/\r?\n/).map((line) => line.trim());
  const text = lines.join('\n');
  const last = (pattern: RegExp) => { const found = [...text.matchAll(pattern)].at(-1)?.[1]; return found === undefined ? undefined : Number(found); };
  const totals = lines.filter((line) => /^Tests:?\s/.test(line));
  const total = (word: string) => totals.map((line) => line.split(/[\s,|]+/)).map((words) => Number(words[words.indexOf(word) - 1])).filter(Number.isInteger).at(-1);
  const sum = (pattern: RegExp) => [...text.matchAll(pattern)].reduce((all, [, count]) => all + Number(count), 0);
  return {
    passed: total('passed') ?? last(/^(\d+) passing/gm) ?? sum(/^# pass (\d+)/gm),
    failed: total('failed') ?? last(/^(\d+) failing/gm) ?? sum(/^# fail (\d+)/gm),
    names: new Set(lines.filter((line) => failedTest.test(line)).map(testName).filter(Boolean)),
  };
}

/**
 * A project whose tests already fail can still answer the question: did the candidate add a failure?
 * It counts only when tests really ran, every failure is one the baseline had, and no fewer tests pass.
 */
export function noNewFailures(baseline: readonly string[], candidate: string): Unchanged | undefined {
  const before = baseline.map(testSummary);
  const after = testSummary(candidate);
  const known = new Set(before.flatMap(({ names }) => [...names]));
  const conclusive = before.length >= 2 && before.every(({ passed, failed }) => passed > 0 && failed > 0)
    && known.size > 0 && after.passed > 0
    && after.passed >= Math.min(...before.map(({ passed }) => passed))
    && after.failed <= Math.max(...before.map(({ failed }) => failed))
    && [...after.names].every((name) => known.has(name));
  return conclusive ? { passed: after.passed, known: after.failed } : undefined;
}
