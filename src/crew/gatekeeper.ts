import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { redact } from './agents.js';

export type GateCondition = { metricKey: string; status: string; actualValue?: string | undefined; errorThreshold?: string | undefined };
export type GateIssue = { rule: string; message: string; file: string; line: number | null };
export type GateResult = { gate: 'passed' | 'failed' | 'timeout' | 'unverified'; conditions: GateCondition[]; issueCount: number; issues: GateIssue[] };
export type PullRequest = { number: number; url: string };

const projectStatus = z.object({ projectStatus: z.object({ status: z.string(), conditions: z.array(z.object({
  metricKey: z.string(), status: z.string(), actualValue: z.string().optional(), errorThreshold: z.string().optional(),
})).default([]) }) });
const issuePage = z.object({ paging: z.object({ total: z.int().nonnegative() }), issues: z.array(z.object({
  rule: z.string(), message: z.string(), component: z.string(), line: z.int().optional(),
})) });
const pullRequests = z.object({ pullRequests: z.array(z.object({ key: z.string(), analysisDate: z.string().optional() })) });

export const emptyGate = (gate: GateResult['gate']): GateResult => ({ gate, conditions: [], issueCount: 0, issues: [] });

export async function waitForGate({ token, project, pr, notBefore, fetch: request = fetch, now = Date.now, sleep = delay,
  timeoutMs = 20 * 60_000, intervalMs = 30_000, deadline = now() + timeoutMs, headAnalyzed, nudge, nudgeAfterMs = 4 * 60_000,
}: {
  token?: string | undefined; project: string; pr: number; notBefore?: number;
  fetch?: typeof fetch; now?: () => number; sleep?: (ms: number) => Promise<unknown>;
  timeoutMs?: number; intervalMs?: number; deadline?: number; headAnalyzed?: () => Promise<boolean>;
  /** Ask for the analysis again, once. SonarQube sometimes never receives GitHub's first event for a pull request. */
  nudge?: () => Promise<void>; nudgeAfterMs?: number;
}): Promise<GateResult> {
  if (!token) return emptyGate('unverified');
  const pullRequest = String(pr);
  const nudgeAt = now() + nudgeAfterMs;
  let nudged = nudge === undefined;
  while (now() < deadline) {
    try {
      const fresh = notBefore === undefined || await freshAnalysis(notBefore);
      const status = fresh && (!headAnalyzed || await headAnalyzed()) ? projectStatus.safeParse(await get('qualitygates/project_status', {
        projectKey: project, pullRequest,
      })).data?.projectStatus : undefined;
      if (status?.status === 'OK' || status?.status === 'ERROR') {
        const { issueCount, issues } = await fetchIssues();
        return { gate: status.status === 'OK' ? 'passed' : 'failed', conditions: status.conditions, issueCount, issues };
      }
    } catch {
      // Pending analysis and transient provider failures are never recorded as a pass.
    }
    if (!nudged && now() >= nudgeAt) {
      nudged = true;
      await nudge?.().catch(() => { /* the wait still ends at its deadline as unverified */ });
    }
    const remaining = deadline - now();
    if (remaining > 0) await sleep(Math.min(intervalMs, remaining));
  }
  return emptyGate('timeout');

  async function freshAnalysis(since: number): Promise<boolean> {
    const response = pullRequests.safeParse(await get('project_pull_requests/list', { project }));
    const analysis = response.data?.pullRequests.find(({ key }) => key === pullRequest)?.analysisDate;
    return analysis !== undefined && Date.parse(analysis) >= since;
  }

  async function fetchIssues() {
    const issues: GateIssue[] = [];
    let issueCount = 0;
    for (let page = 1; page <= 20; page++) {
      const data = issuePage.parse(await get('issues/search', {
        componentKeys: project, pullRequest, resolved: 'false', inNewCodePeriod: 'true', p: String(page), ps: '500',
      }));
      issueCount = data.paging.total;
      issues.push(...data.issues.map(({ rule, message, component, line }) => ({
        rule: redact(rule), message: redact(message), file: redact(component.startsWith(`${project}:`) ? component.slice(project.length + 1) : component),
        line: line ?? null,
      })));
      if (issues.length >= issueCount || data.issues.length === 0) break;
    }
    return { issueCount, issues };
  }

  async function get(path: string, search: Record<string, string>): Promise<unknown> {
    const remaining = deadline - now();
    if (remaining <= 0) return null;
    const url = new URL(`https://sonarcloud.io/api/${path}`);
    url.search = new URLSearchParams(search).toString();
    const response = await request(url, { headers: { Authorization: `Bearer ${token}` }, redirect: 'error',
      signal: AbortSignal.timeout(Math.min(15_000, remaining)) });
    return response.ok ? response.json() : null;
  }
}
