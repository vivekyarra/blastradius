import { readJson } from '../state/atomic.js';
import { artifact, checkpoint, matrixResults } from './artifacts.js';
import { lastPublished, saveApprovals, type FixedCluster } from './fixer.js';
import type { GateResult } from './gatekeeper.js';
import type { JudgedCluster } from './judge.js';
import type { PhaseHandlers } from './pipeline.js';
import { makeRetest } from './retest.js';

export type Verification = { cluster: string; tests: VerificationTest[]; verdict: string; reasons: string[] };

type VerificationTest = { dependent: string; was: 'newly-broken' | 'compatible'; status: 'pass' | 'fail' | 'infra-error' | 'timeout' };

export function verificationVerdict(tests: VerificationTest[], libraryTests: boolean, gate: GateResult['gate']) {
  const reasons = tests.filter(({ status }) => status !== 'pass').map(({ dependent, was, status }) => `${dependent} (${was}): ${status}`);
  if (!tests.some(({ was }) => was === 'newly-broken')) reasons.push('No previously broken dependent was retested');
  if (!libraryTests) reasons.push('Library tests did not pass');
  if (gate !== 'passed') reasons.push(`Quality gate: ${gate}`);
  return { verdict: reasons.length ? 'fix-unproven' : 'fix-proven', reasons };
}

export function verifyPhase(factory = makeRetest): PhaseHandlers['verify'] {
  return async (context) => checkpoint(artifact(context, 'verify.json'), async () => {
    const judged = await readJson<JudgedCluster[]>(artifact(context, 'judge.json')) ?? [];
    const fixes = await readJson<FixedCluster[]>(artifact(context, 'fixer.json')) ?? [];
    const compatible = matrixResults(context).filter(({ verdict }) => verdict === 'compatible').map(({ npmName }) => npmName).sort();
    const retest = factory(context);
    const output = [];
    for (const { cluster, dependents } of judged.filter(({ blame }) => blame === 'library-regression')) {
      const attempts = fixes.find((fix) => fix.cluster === cluster)?.attempts ?? [];
      const attempt = lastPublished(attempts);
      const sha = attempt?.sha ?? null;
      const tests: VerificationTest[] = [];
      if (sha) {
        const selected = [...dependents.map((dependent) => ({ dependent, was: 'newly-broken' as const })),
          ...compatible.map((dependent) => ({ dependent, was: 'compatible' as const }))];
        for (const [index, test] of selected.entries()) {
          const step = `verify-${cluster}-${index}-${sha}`;
          const status = await checkpoint(artifact(context, 'verify', `${step}.json`), () =>
            retest(test.dependent, sha, step).catch(() => 'infra-error' as const));
          tests.push({ ...test, status });
        }
      }
      const result = verificationVerdict(tests, attempt?.libraryTests ?? false, attempt?.gate.gate ?? 'unverified');
      if (!sha) result.reasons.push('No fix commit was published');
      output.push({ cluster, sha, pr: attempt?.pr ?? null, tests, ...result });
    }
    await saveApprovals(context, fixes);
    return output;
  });
}
