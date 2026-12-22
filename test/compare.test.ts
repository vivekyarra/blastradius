import assert from 'node:assert/strict';
import { test } from 'node:test';
import { noNewFailures, testSummary } from '../src/crew/compare.js';

const mocha = (passing: number, names: string[]) => [`  ${passing} passing (31s)`, `  ${names.length} failing`, ...names.map((name, i) => `  ${i + 1}) ${name}`)].join('\n');

test('reads totals and failing names from the common test runners', () => {
  assert.deepEqual(testSummary(mocha(69, ['reads a sitemap (120ms)', 'follows an index'])), { passed: 69, failed: 2, names: new Set(['reads a sitemap', 'follows an index']) });
  const vitest = testSummary('\u001b[31m FAIL \u001b[39m src/a.test.ts > parses 12ms\n Test Files  1 failed | 6 passed (7)\n      Tests  1 failed | 217 passed (218)');
  assert.deepEqual([vitest.passed, vitest.failed], [217, 1]);
  assert.deepEqual([testSummary('# pass 3\n# fail 1\n# pass 4\n# fail 0').passed, testSummary('Tests:       1 failed, 8 passed, 9 total').failed], [7, 1]);
});

test('a project with known failures is conclusive only when the candidate adds nothing', () => {
  const before = [mocha(69, ['a', 'b']), mocha(69, ['a', 'b'])];
  assert.deepEqual(noNewFailures(before, mocha(69, ['a', 'b'])), { passed: 69, known: 2 });
  assert.deepEqual(noNewFailures(before, mocha(70, ['b'])), { passed: 70, known: 1 });
  assert.equal(noNewFailures(before, mocha(69, ['a', 'c'])), undefined, 'a different failure is new');
  assert.equal(noNewFailures(before, mocha(60, ['a', 'b'])), undefined, 'tests that vanish are not a pass');
  assert.equal(noNewFailures(before, 'error TS1435: Unknown keyword'), undefined, 'a build break is not unchanged');
  assert.equal(noNewFailures([mocha(0, ['a']), mocha(0, ['a'])], mocha(0, ['a'])), undefined, 'nothing passed, so nothing was tested');
  assert.equal(noNewFailures([mocha(69, ['a'])], mocha(69, ['a'])), undefined, 'one baseline run cannot establish known failures');
});
