import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export type Git = (cwd: string, ...args: string[]) => Promise<string>;

const exec = promisify(execFile);

// Run only Git on the host, not checkout hooks or user-configured filters.
// core.longpaths lets Windows check out deep monorepos without relying on machine-wide config.
export const git: Git = async (cwd, ...args) => {
  const { stdout } = await exec('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.longpaths=true', ...args], {
    cwd, timeout: args[0] === 'fetch' ? 1_200_000 : 300_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' },
  });
  return stdout;
};
