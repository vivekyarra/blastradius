import { readdir, readFile } from 'node:fs/promises';
import type { Config } from '../config.js';
import { DEFAULT_LIBRARY_PROJECT } from '../config.js';
import { workName, type DependentResult, type Verdict } from '../runner/dependent.js';
import { isMissingFile, readJson, writeTextAtomic } from '../state/atomic.js';
import { readRunLog, type LogEntry } from '../state/run-log.js';
import { plainText } from '../text.js';
import { redact } from './agents.js';
import { artifact, checkpoint, matrixResults } from './artifacts.js';
import type { BisectedCluster } from './bisect.js';
import { noNewFailures, type Unchanged } from './compare.js';
import { lastPublished, type FixAttempt, type FixedCluster, type TirionResult } from './fixer.js';
import type { PullRequest } from './gatekeeper.js';
import type { JudgedCluster } from './judge.js';
import type { PhaseHandlers } from './pipeline.js';
import type { Verification } from './verify.js';

export type ReportRun = { config: Config; runId: string };
type Link = { text: string; url: string };
type Part = string | Link;
type Line = Part[];
type Section = { name: string; lines: Line[] };
type Approval = { cluster: string; pr: PullRequest; status: string };
const link = (text: string, url: string): Link => ({ text, url });
const prLink = ({ number, url }: PullRequest) => link(`fix PR #${number}`, url);
const format = (n: number) => n.toLocaleString('en-US');
const eventText = ({ ts, event, detail, item }: LogEntry) =>
  `${ts} ${event}${item ? `: ${item}` : ''}${typeof detail === 'string' ? ` — ${detail}` : ''}`;

async function files<T>(run: ReportRun, dir: string, pattern: RegExp) {
  const names = await readdir(artifact(run, dir)).catch((error: unknown) => {
    if (!isMissingFile(error)) throw error;
    return [];
  });
  return Promise.all(names.filter((name) => pattern.test(name)).sort((a, b) => a.localeCompare(b, 'en-US')).map(async (name) => ({
    name, value: await readJson<T>(artifact(run, dir, name)),
  })));
}

async function facts(run: ReportRun) {
  const json = <T>(name: string) => readJson<T>(artifact(run, `${name}.json`));
  const [results, judge, judgeFiles, bisect, bisectFiles, fixer, attemptFiles, receipts, libraryTests, verify, verifyFiles, approvals] = await Promise.all([
    files<DependentResult>(run, 'results', /\.json$/), json<JudgedCluster[]>('judge'),
    files<JudgedCluster>(run, 'judge', /^[a-f0-9]{16}\.json$/), json<BisectedCluster[]>('bisect'),
    files<Omit<BisectedCluster, 'cluster' | 'probeCount'> & { probes: unknown[] }>(run, 'bisect', /\.json$/),
    json<FixedCluster[]>('fixer'), files<FixAttempt>(run, 'fixer', /-checkpoint\d+\.json$/),
    files<TirionResult>(run, 'fixer', /-attempt\d+\.json$/), files<unknown>(run, 'fixer', /-tests\d+\.json$/),
    json<Verification[]>('verify'), files<unknown>(run, 'verify', /\.json$/), json<Approval[]>('approvals'),
  ]);
  const attempts = new Map<string, FixAttempt[]>();
  for (const { name, value } of attemptFiles) {
    if (!value) continue;
    const cluster = name.replace(/-checkpoint\d+\.json$/, '');
    attempts.set(cluster, [...(attempts.get(cluster) ?? []), value]);
  }
  for (const fix of fixer ?? []) attempts.set(fix.cluster, fix.attempts);
  const usage = new Map(receipts.flatMap(({ name, value }) => value ? [[name, value] as const] : []));
  for (const [cluster, rounds] of attempts) {
    for (const round of rounds) usage.set(`${cluster}-attempt${round.number}.json`, round.tirion);
  }
  const tested = results.flatMap(({ value }) => value ? [value] : []);
  const unchanged = new Map<string, Unchanged>();
  for (const { npmName, verdict, baseline } of tested) {
    if (verdict !== 'baseline-broken') continue;
    const read = (step: string) => readFile(artifact(run, 'jobs', workName(npmName), `${step}.log`), 'utf8').catch(() => '');
    const found = noNewFailures(await Promise.all(baseline.map((_, index) => read(`baseline-${index + 1}`))), await read('candidate-1'));
    if (found) unchanged.set(npmName, found);
  }
  return {
    unchanged,
    results: results.flatMap(({ value }) => value ? [value] : []).sort((a, b) => a.npmName.localeCompare(b.npmName)),
    judge: judge ?? judgeFiles.flatMap(({ value }) => value ? [value] : []),
    bisect: bisect ?? bisectFiles.flatMap(({ name, value }) => value ? [{ ...value, cluster: name.slice(0, -5), probeCount: value.probes.length }] : []),
    attempts, usage: [...usage.values()], libraryTests: libraryTests.length, verify: verify ?? [],
    retests: verify?.reduce((n, row) => n + row.tests.length, 0) ?? verifyFiles.length,
    approvals: approvals?.filter(({ status }) => status === 'awaiting-human') ?? [],
    log: readRunLog(run.config.paths.runsDir, run.runId),
  };
}
type Facts = Awaited<ReturnType<typeof facts>>;

function headline(candidate: string, { results, log, unchanged }: Facts) {
  const tested = results.filter(({ baseline, candidate }) => baseline.length > 0 && candidate.length > 0);
  const comparable = tested.filter(({ verdict, npmName }) => verdict === 'compatible' || verdict === 'newly-broken' || unchanged.has(npmName));
  const broken = comparable.filter(({ verdict }) => verdict === 'newly-broken');
  if (broken.length > 0) {
    const known = broken.every(({ weeklyDownloads }) => weeklyDownloads !== undefined);
    const downloads = broken.reduce((sum, row) => sum + (row.weeklyDownloads ?? 0), 0);
    return `Shipping ${candidate} would break ${broken.length} of ${comparable.length} dependents (${known ? `${format(downloads)} weekly downloads` : 'weekly downloads unavailable'})`;
  }
  if (comparable.length > 0 && comparable.length === results.length && log.some(({ phase, event }) => phase === 'matrix' && event === 'finished') &&
      !log.some(({ event, detail }) => event === 'job.dead-lettered' || (typeof detail === 'object' && detail !== null &&
        'dead' in detail && typeof detail.dead === 'number' && detail.dead > 0))) {
    return `No dependent breaks: ${candidate} looks safe for the ${comparable.length} dependents tested`;
  }
  return `No dependent breaks confirmed for ${candidate}: ${comparable.length} conclusive comparisons`;
}

function breakLines({ config }: ReportRun, { judge, bisect, results }: Facts): Line[] {
  const rows: Line[] = [];
  const nameOf = breakNames(judge);
  for (const cluster of judge) {
    const finding = bisect.find((row) => row.cluster === cluster.cluster);
    const culprit = finding?.culprit;
    const repo = config.target.repoUrl.replace(/(?:\.git)?\/$|\.git$/i, '');
    rows.push([`${nameOf(cluster.cluster)}: ${blameText[cluster.blame]}. `, ...(culprit ? ['Culprit ',
      link(culprit.sha.slice(0, 8), `${repo}/commit/${encodeURIComponent(culprit.sha)}`), ` — ${culprit.subject}.`] :
      [`Culprit not established${finding?.unresolved ? `: ${finding.unresolved}` : '.'}`])]);
    rows.push([cluster.explanation]);
    for (const name of cluster.dependents) {
      const dependent = config.dependents.find(({ npmName }) => npmName === name);
      const tail = results.find(({ npmName }) => npmName === name)?.candidate.find(({ status }) => status === 'fail')?.logTail
        ?? (cluster.fastest === name ? cluster.failingTail : []);
      const lines = tail.map(plainText);
      const failure = lines.find((line) => /\b(?:FAIL|AssertionError|TypeError|error TS\d+)\b|\bError:|[✕×]/.test(line)) ?? lines.find((line) => line.trim());
      const buildOnly = results.some((row) => row.npmName === name && row.buildOnly);
      rows.push([dependent ? link(name, dependent.repoUrl) : name, ` — ${failure?.trim().slice(0, 400) || 'failing test line not recorded'}${buildOnly ? ' (build break; its tests are unreliable on the baseline)' : ''}`]);
    }
  }
  const judged = new Set(judge.flatMap(({ dependents }) => dependents));
  for (const { npmName, verdict } of results) if (verdict === 'newly-broken' && !judged.has(npmName)) rows.push([`${npmName}: recorded matrix break; no judge finding saved.`]);
  return rows;
}

/** Readers know breaks by number and by project; cluster hashes only matter inside the evidence files. */
export function breakNames(judge: readonly Pick<JudgedCluster, 'cluster' | 'dependents'>[]): (cluster: string) => string {
  const names = new Map(judge.map(({ cluster, dependents }, index) => [cluster,
    `Break ${index + 1} (${dependents.length === 1 ? dependents[0] : `${dependents.length} projects`})`]));
  return (cluster) => names.get(cluster) ?? cluster;
}

const blameText: Record<JudgedCluster['blame'], string> = {
  'library-regression': 'the library broke existing callers',
  'dependent-relied-on-internal': 'the project relied on library internals',
  environment: 'an environment problem',
};

function attemptLine(run: ReportRun, attempt: FixAttempt, previous?: FixAttempt): Line {
  const { number, tirion, pr, gate } = attempt;
  const sonar = new URL('https://sonarcloud.io/summary/new_code');
  sonar.searchParams.set('id', run.config.sonar.libraryProjectKey ?? DEFAULT_LIBRARY_PROJECT);
  if (pr) sonar.searchParams.set('pullRequest', String(pr.number));
  const issueKey = ({ file, rule, message }: FixAttempt['gate']['issues'][number]) => `${file}\n${rule}\n${message}`;
  const comparable = [gate, previous?.gate].every((entry) => entry && ['passed', 'failed'].includes(entry.gate) && entry.issueCount === entry.issues.length);
  const current = gate.issues.map(issueKey);
  const absent = previous?.gate.issues.map(issueKey).filter((key) => {
    const index = current.indexOf(key);
    if (index < 0) return true;
    current.splice(index, 1);
    return false;
  }).length;
  const issueChange = comparable ? `${absent} prior issues no longer reported` : 'issues fixed not verifiable from saved analyses';
  const analyzed = gate.gate === 'passed' || gate.gate === 'failed';
  if (attempt.sha && !pr) {
    return [`Attempt ${number}: Tirion session ${tirion.session_id ?? 'not recorded'}. Rejected before a pull request, because the patch did not repair every broken project. The failure went back to Tirion.`];
  }
  return [`Attempt ${number}: Tirion session ${tirion.session_id ?? 'not recorded'} (${tirion.outcome}; ${tirion.exit_classification}). `,
    'SonarQube quality gate: ', pr ? link(gate.gate, sonar.href) : gate.gate,
    ...(analyzed ? [] : [' — gate was not verified']),
    `. ${analyzed ? `${gate.issueCount} new issues reported; ${issueChange}` : 'new issues found or fixed not verified'}.`,
    ...(attempt.libraryTests ? [] : [' Library tests not passed.']),
    ...gate.issues.slice(0, 3).map(({ rule, file, line, message }) => ` ${rule} (${file}${line === null ? '' : `:${line}`}): ${message}`)];
}

function fixLines(run: ReportRun, { judge, attempts, verify }: Facts): Line[] {
  const lines: Line[] = [];
  const nameOf = breakNames(judge);
  const clusters = new Set([...judge.filter(({ blame }) => blame === 'library-regression').map(({ cluster }) => cluster), ...attempts.keys()]);
  for (const cluster of clusters) {
    const rounds = attempts.get(cluster) ?? [];
    lines.push([`${nameOf(cluster)}: ${rounds.length} fix ${rounds.length === 1 ? 'attempt' : 'attempts'}`]);
    for (const [index, attempt] of rounds.entries()) lines.push(attemptLine(run, attempt, rounds[index - 1]));
    const proof = verify.find((row) => row.cluster === cluster);
    if (proof && proof.tests.length > 0) {
      const tally = (was: Verification['tests'][number]['was']) => {
        const tests = proof.tests.filter((test) => test.was === was);
        return `${tests.length} ${was === 'newly-broken' ? 'broken' : 'compatible'} → ${tests.filter(({ status }) => status === 'pass').length} ${was === 'newly-broken' ? 'now' : 'still'} passing`;
      };
      lines.push([`Re-proof: ${proof.verdict}; ${tally('newly-broken')}, ${tally('compatible')}.`]);
    } else lines.push(['Re-proof: no completed comparison saved.']);
    const pr = lastPublished(rounds)?.pr;
    if (pr) lines.push([prLink(pr)]);
  }
  return lines;
}

function problems({ log, results, bisect, verify, judge, unchanged }: Facts): Line[] {
  const lines: Line[] = [];
  const nameOf = breakNames(judge);
  const restarts = log.filter(({ event }) => event === 'run.resumed');
  lines.push([`Restarts: ${restarts.length} recorded.`]);
  for (const row of log) {
    if (['run.resumed', 'run.interrupted', 'phase.failed', 'dependent.skipped', 'job.dead-lettered', 'job.failed'].includes(row.event)) lines.push([eventText(row)]);
    if (row.event === 'resume.queue' && typeof row.detail === 'object' && row.detail !== null && 'done' in row.detail) {
      lines.push([`${row.ts} — ${String(row.detail.done)} acknowledged jobs retained on resume.`]);
    }
    if (row.event === 'finished' && row.phase === 'matrix' && typeof row.detail === 'object' && row.detail !== null &&
        'dead' in row.detail && typeof row.detail.dead === 'number' && row.detail.dead > 0) {
      lines.push([`Dead-lettered jobs at matrix completion: ${row.detail.dead}.`]);
    }
  }
  for (const { verdict, npmName, error } of results) {
    if (verdict === 'infra-error') lines.push([`${npmName}: infrastructure error${error ? ` — ${error.split(/\r?\n/, 1)[0]}` : ''}`]);
    if (unchanged.has(npmName)) continue;
    const reason = exclusionReasons[verdict];
    if (reason) lines.push([`${npmName}: ${verdict} — ${reason}; excluded from the break comparison.`]);
  }
  for (const row of bisect) if (row.unresolved) lines.push([`${nameOf(row.cluster)}: bisect unresolved — ${row.unresolved}`]);
  for (const row of verify) for (const reason of row.reasons) lines.push([`${nameOf(row.cluster)}: ${reason}`]);
  return lines;
}

// Each excluded verdict is a fact about the dependent, never a judgement on the library.
const exclusionReasons: Partial<Record<Verdict, string>> = {
  'baseline-broken': 'its tests already fail on the baseline release',
  flaky: 'its result changed between identical runs',
  timeout: 'its tests did not finish within the time limit',
  'not-a-dependent': 'it never installs the target package',
  unavailable: 'its source could not be checked out',
  'install-failed': 'its own install fails before the library is swapped in',
};
const verdictOrder: Verdict[] = ['newly-broken', 'compatible', 'baseline-broken', 'flaky', 'timeout', 'install-failed',
  'not-a-dependent', 'unavailable', 'infra-error'];

export function verdictSummary(results: readonly { verdict: Verdict; npmName?: string }[], unchanged: ReadonlyMap<string, Unchanged> = new Map()): string {
  const labels = results.map(({ verdict, npmName }) => npmName !== undefined && unchanged.has(npmName) ? 'no new failures' as const : verdict);
  const counts = (['newly-broken', 'compatible', 'no new failures', ...verdictOrder.slice(2)] as const)
    .map((label) => [label, labels.filter((entry) => entry === label).length] as const)
    .filter(([, count]) => count > 0);
  return `Verdicts (${results.length} dependents): ${counts.length ? counts.map(([verdict, count]) => `${count} ${verdict}`).join(', ') : 'none recorded'}.`;
}

function asTotal(usage: TirionResult['usage'], fields: string[]): number | undefined {
  for (const prefix of ['', 'session.', 'totals.', 'session.totals.', 'tokens.', 'session.tokens.', 'totals.tokens.', 'session.totals.tokens.', 'turn.', 'turn.tokens.']) {
    const values = fields.map((field) => usage[prefix + field]);
    if (values.every((value) => value !== undefined)) return values.reduce((sum, value) => sum + value, 0);
  }
}

function stats({ log, results, bisect, retests, usage, libraryTests, unchanged }: Facts): Line[] {
  const start = log.find(({ event }) => event === 'run.started')?.ts;
  const end = log.filter(({ event }) => event === 'run.finished').at(-1)?.ts;
  const asOf = end ?? log.at(-1)?.ts;
  const elapsed = start && asOf ? Date.parse(asOf) - Date.parse(start) : undefined;
  const probes = bisect.reduce((n, row) => n + row.probeCount, 0);
  const matrixRuns = log.filter(({ event }) => /^(?:baseline|candidate)\.(?:pass|fail)$/.test(event)).length;
  const savedRuns = results.reduce((n, row) => n + row.candidate.length + row.baseline.length, 0);
  const tally = (field: (row: TirionResult['usage']) => number | undefined) => {
    const values = usage.map(({ usage }) => field(usage));
    const known = values.filter((value) => value !== undefined);
    return `${format(known.reduce((a, b) => a + b, 0))} recorded${known.length < values.length ? ` (${values.length - known.length} receipts missing usage)` : ''}`;
  };
  const models = log.filter(({ event }) => event === 'model.requested').length;
  const retestExecutions = log.filter(({ event }) => event === 'retest.executed').length;
  return [[`Start: ${start ?? 'unknown'}; end: ${end ?? (asOf ? `${asOf} (evidence cutoff; completion not recorded)` : 'unknown')}; wall-clock: ${elapsed === undefined ? 'unknown' : `${format(Math.round(elapsed / 1000))}s${end ? '' : ' so far'}`}.`],
    [`Dependents tested on both refs (recorded results): ${results.filter(({ baseline, candidate }) => baseline.length && candidate.length).length}.`],
    [verdictSummary(results, unchanged)],
    ...(unchanged.size ? [[`No new failures: some tests of these projects already failed on the baseline, and the candidate added none. ${[...unchanged]
      .map(([name, { passed, known }]) => `${name} (${format(passed)} pass, ${format(known)} known ${known === 1 ? 'failure' : 'failures'})`).join('; ')}.`]] : []),
    [`Test runs recorded: ${Math.max(matrixRuns, savedRuns)} matrix, ${retestExecutions} downstream retest executions logged. Bisect probes: ${probes}; re-proof checks: ${retests}; fix test steps: ${libraryTests}.`],
    [`Tirion runs with saved receipts: ${usage.length}; tokens: ${tally((row) => asTotal(row, ['total_tokens']) ?? asTotal(row, ['input_tokens', 'output_tokens']))}.`],
    [`Model calls: ${models} crew requests logged; Tirion: ${tally((row) => asTotal(row, ['model_requests']) ?? asTotal(row, ['requests']))}.`]];
}

function sections(run: ReportRun, data: Facts): Section[] {
  const problemsFound = problems(data);
  const nameOf = breakNames(data.judge);
  const approvals = data.approvals.map(({ cluster, pr }) => [prLink(pr), ` — ${nameOf(cluster)}; ${
    data.verify.some((row) => row.cluster === cluster && row.verdict === 'fix-proven') ? 'proven on real projects' : 'not proven yet'}, awaiting human approval per approvals.json`]);
  const notProven = data.verify.filter(({ verdict }) => verdict !== 'fix-proven').map(({ cluster }) => [`${nameOf(cluster)}: fix not proven.`]);
  const failed = data.log.filter(({ event }) => event === 'phase.failed' || event === 'job.dead-lettered').map((row) => [eventText(row)]);
  for (const { npmName, verdict } of data.results) if (verdict === 'infra-error') failed.push([`${npmName}: infrastructure error.`]);
  return [
    { name: 'Needs you', lines: [...approvals, ...failed, ...notProven,
      ...(problemsFound.length > 1 ? [['See “What went wrong tonight” for exclusions and failures.']] : [])] },
    { name: 'Breaks found', lines: breakLines(run, data) },
    { name: 'Fixes', lines: fixLines(run, data) },
    { name: 'What went wrong tonight', lines: problemsFound },
    { name: 'Night stats', lines: stats(data) },
  ];
}

const safeText = (text: string) => plainText(redact(text));
const md = (text: string) => safeText(text).replace(/[\\`*[\]<>_]/g, '\\$&');
const html = (text: string) => safeText(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

function safeUrl(raw: string) {
  try {
    const url = new URL(redact(raw));
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) return undefined;
    return url.href.replaceAll('(', '%28').replaceAll(')', '%29');
  } catch { return undefined; }
}

function renderLine(line: Line, escape: typeof md, anchor: (text: string, url: string) => string): string {
  return line.map((part) => {
    if (typeof part === 'string') return escape(part);
    const url = safeUrl(part.url);
    return url ? anchor(escape(part.text), url) : escape(part.text);
  }).join('');
}

const css = 'html{color-scheme:light dark}body{background:#fff;color:#20242c;font:1rem/1.6 system-ui,sans-serif;margin:auto;max-width:48rem;padding:1rem;overflow-wrap:anywhere}h1,h2{line-height:1.2}ul{padding-left:1.25rem}li{margin:.4rem 0}a{color:#064da2}@media(prefers-color-scheme:dark){body{background:#16181c;color:#eee}a{color:#a8ccff}}';

export async function generateReport(run: ReportRun) {
  const data = await facts(run);
  if (!data.log.length && !data.results.length) throw new Error(`No run evidence for ${run.runId}`);
  const title = headline(run.config.target.candidateRef, data);
  const content = sections(run, data).map(({ name, lines }) => ({ name, lines: lines.length ? lines : [['None recorded.']] }));
  const markdown = [`# ${md(title)}`, ...content.map(({ name, lines }) =>
    `## ${name}\n\n${lines.map((line) => `- ${renderLine(line, md, (text, url) => `[${text}](${url})`)}`).join('\n')}`)].join('\n\n');
  const body = content.map(({ name, lines }) => `<section><h2>${name}</h2><ul>${lines.map((line) =>
    `<li>${renderLine(line, html, (text, url) => `<a href="${html(url)}">${text}</a>`)}</li>`).join('')}</ul></section>`).join('\n');
  const page = `<!doctype html>\n<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">\n<title>${html(title)}</title><style>${css}</style>\n<main><h1>${html(title)}</h1>\n${body}</main></html>\n`;
  const markdownPath = artifact(run, 'morning-report.md');
  const htmlPath = artifact(run, 'morning-report.html');
  await Promise.all([writeTextAtomic(markdownPath, `${markdown}\n`), writeTextAtomic(htmlPath, page)]);
  const terminal = [safeText(title), ...content.flatMap(({ name, lines }, index) => {
    const limit = index === 0 ? 5 : index === 4 ? lines.length : 1;
    return [`${name}:`, ...lines.slice(0, limit).map((line) => `  ${renderLine(line, safeText, (text, url) => `${text}: ${url}`)}`),
      ...(lines.length > limit ? [`  +${lines.length - limit} more in the report`] : [])];
  }), markdownPath, htmlPath].join('\n');
  return { markdownPath, htmlPath, terminal };
}

export const summaryPhase: PhaseHandlers['report'] = async (context) => checkpoint(artifact(context, 'summary.json'), async () => {
  const rows = await readJson<Verification[]>(artifact(context, 'verify.json')) ?? [];
  return {
    matrix: context.queue.counts(),
    verdicts: matrixResults(context).reduce<Record<string, number>>((counts, { verdict }) => {
      counts[verdict] = (counts[verdict] ?? 0) + 1;
      return counts;
    }, {}),
    clusters: rows.length,
    proven: rows.filter(({ verdict }) => verdict === 'fix-proven').length,
    unproven: rows.filter(({ verdict }) => verdict === 'fix-unproven').length,
  };
});

export const heraldPhase: PhaseHandlers['report'] = async (context) => {
  const summary = await summaryPhase(context);
  await generateReport(context);
  return summary;
};
