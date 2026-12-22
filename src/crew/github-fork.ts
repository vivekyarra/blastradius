import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { PullRequest } from './gatekeeper.js';

const exec = promisify(execFile);
const repoPattern = /^https:\/\/github\.com\/([\w-]+\/[\w.-]+?)(?:\.git)?\/?$/;
const prSchema = z.object({ number: z.int().positive(), url: z.url() });
const checkSchema = z.object({ check_runs: z.array(z.object({ name: z.string(), status: z.string(), app: z.object({ slug: z.string() }).nullish() })) });

async function command(program: string, args: string[], cwd: string, env = process.env) {
  try {
    return (await exec(program, args, { cwd, env, timeout: 90_000, windowsHide: true })).stdout.trim();
  } catch {
    throw new Error(`${program} ${args[0]} failed (output withheld)`);
  }
}

export function githubFork(url: string, cwd: string, execute = command) {
  const match = repoPattern.exec(url)?.[1];
  if (!match) throw new Error('Expected a GitHub HTTPS fork URL');
  const slug: string = match;
  const gh = (...args: string[]) => execute('gh', args, cwd);
  return { publish, headAnalyzed, reopen };

  /** Close and reopen the pull request, which makes GitHub send its event again. */
  async function reopen(number: number): Promise<void> {
    await gh('pr', 'close', String(number), '--repo', slug);
    await gh('pr', 'reopen', String(number), '--repo', slug);
  }

  async function publish(branch: string, sha: string, title: string, body: string): Promise<PullRequest> {
    const token = await gh('auth', 'token', '--hostname', 'github.com');
    if (!token) throw new Error('GitHub CLI returned no token');
    const authorization = Buffer.from(`x-access-token:${token}`).toString('base64');
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0', GIT_TRACE: '0', GIT_TRACE_CURL: '0', GIT_CURL_VERBOSE: '0',
      GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '',
      GIT_CONFIG_KEY_1: 'http.https://github.com/.extraheader', GIT_CONFIG_VALUE_1: `Authorization: Basic ${authorization}`,
    };
    await execute('git', ['-c', 'core.hooksPath=/dev/null', 'push', 'fork', `${sha}:refs/heads/${branch}`], cwd, env);
    const find = async () => z.array(prSchema).parse(JSON.parse(await gh('pr', 'list', '--repo', slug,
      '--state', 'open', '--head', branch, '--json', 'number,url')))[0];
    const existing = await find();
    if (existing) return existing;
    const base = await gh('repo', 'view', slug, '--json', 'defaultBranchRef', '--jq', '.defaultBranchRef.name');
    if (!base) throw new Error('GitHub fork has no default branch');
    await gh('pr', 'create', '--repo', slug, '--base', base, '--head', branch, '--title', title, '--body', body);
    const created = await find();
    if (!created) throw new Error('Created PR was not visible on the fork');
    return created;
  }

  async function headAnalyzed(sha: string): Promise<boolean> {
    const result = checkSchema.parse(JSON.parse(await gh('api', `repos/${slug}/commits/${sha}/check-runs?per_page=100`)));
    // SonarCloud's PR status is not revision-scoped. Require its completed GitHub
    // check on the exact pushed commit so an old analysis cannot satisfy a retry.
    return result.check_runs.some(({ status, app, name }) => status === 'completed'
      && /^(?:sonarcloud|sonarqube-?cloud)$/.test(app?.slug ?? '') && /sonar(?:cloud|qube)|quality gate/i.test(name));
  }
}
