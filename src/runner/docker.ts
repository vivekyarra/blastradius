import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open } from 'node:fs/promises';
import { dirname, posix, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { DEFAULT_DOCKER_IMAGE } from '../config.js';
import { runPath } from '../state/run-path.js';

export interface SandboxRequest {
  workspace: string;
  cwd?: string;
  command: string;
  logPath: string;
  timeoutSeconds: number;
}

export type SandboxResult = {
  status: 'pass' | 'fail' | 'timeout' | 'infra-error';
  durationMs: number;
  exitCode: number | null;
  logTail: string[];
};

export interface SandboxRunner {
  run(request: SandboxRequest): Promise<SandboxResult>;
}

type DockerCommand = (args: string[], fd: number | 'ignore', signal: AbortSignal) => Promise<number | null>;

const dockerCommand: DockerCommand = (args, fd, signal) => new Promise((resolveExit, reject) => {
  const child = spawn('docker', args, { stdio: ['ignore', fd, fd], signal, windowsHide: true });
  child.once('error', reject);
  child.once('close', resolveExit);
});

async function tail(path: string): Promise<string[]> {
  const lines: string[] = [];
  for await (const line of createInterface({ input: createReadStream(path), crlfDelay: Infinity })) {
    lines.push(line.slice(-8_192));
    if (lines.length > 200) lines.shift();
  }
  return lines;
}

export function dockerSandbox(runId: string, image = DEFAULT_DOCKER_IMAGE, execute = dockerCommand): SandboxRunner {
  runPath('', runId);
  if (image.startsWith('-')) throw new Error('Invalid Docker image');
  return {
    async run({ workspace, cwd = '.', command, logPath, timeoutSeconds }) {
      const workdir = posix.join('/work', cwd);
      if (workdir !== '/work' && !workdir.startsWith('/work/')) throw new Error('Sandbox cwd must be inside /work');
      const name = `blastradius-${runId}-${randomBytes(6).toString('hex')}`;
      const source = `source=${resolve(workspace)}`;
      const mount = `type=bind,"${source.replaceAll('"', '""')}",target=/work`;
      const uid = process.getuid?.();
      const gid = process.getgid?.();
      const ownership = uid === undefined || gid === undefined ? [] : ['--user', `${uid}:${gid}`, '--env', 'HOME=/tmp'];
      const args = ['run', '--rm', '--init', '--name', name, '--cpus', '2', '--memory', '4g', '--pids-limit', '512',
        ...ownership, '--security-opt', 'no-new-privileges', '--mount', mount, '--workdir', workdir, image,
        // The timeout inside the container also bounds orphaned work if the host process is killed.
        'timeout', '--signal=KILL', `${timeoutSeconds + 5}s`, 'bash', '-ec', command];
      await mkdir(dirname(logPath), { recursive: true });
      const output = await open(logPath, 'w');
      const started = performance.now();
      const deadline = AbortSignal.timeout(timeoutSeconds * 1_000);
      let exitCode: number | null = null;
      let status: SandboxResult['status'];
      try {
        exitCode = await execute(args, output.fd, deadline);
        status = exitCode === 0 ? 'pass' : exitCode === 125 || exitCode === null ? 'infra-error' : 'fail';
      } catch (error) {
        status = 'infra-error';
        if (!deadline.aborted) await output.writeFile(`${String(error)}\n`);
      } finally {
        if (deadline.aborted) status = 'timeout';
        // --rm covers normal exits; force removal also kills the container on client timeout.
        try {
          await execute(['rm', '-f', name], 'ignore', AbortSignal.timeout(15_000));
        } catch {
          // Docker may be unavailable; --rm and the in-container deadline are independent fallbacks.
        } finally {
          await output.close();
        }
      }
      return { status, exitCode, durationMs: Math.round(performance.now() - started), logTail: await tail(logPath) };
    },
  };
}
