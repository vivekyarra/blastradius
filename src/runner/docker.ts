import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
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
  volume?: string;
  /** Copy only these top-level entries into an already seeded volume. Omit to copy the full workspace. */
  syncPaths?: readonly string[];
}

export type SandboxResult = {
  status: 'pass' | 'fail' | 'timeout' | 'infra-error';
  durationMs: number;
  exitCode: number | null;
  logTail: string[];
};

export interface SandboxRunner {
  run(request: SandboxRequest): Promise<SandboxResult>;
  removeVolume(name: string): Promise<void>;
  hasVolume?(name: string): Promise<boolean>;
}

type DockerCommand = (args: string[], fd: number | 'ignore' | 'inherit', signal: AbortSignal) => Promise<number | null>;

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

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function workspaceVolume(runId: string, workspace: string): string {
  // A replayed job needs a clean volume even if the previous process was killed.
  const hash = createHash('sha256').update(resolve(workspace)).update(randomBytes(8)).digest('hex').slice(0, 16);
  return `blastradius-${runId}-${hash}`;
}

function volumeName(name: string): string {
  if (!/^[a-z0-9][a-z0-9_.-]+$/i.test(name)) throw new Error('Invalid Docker volume name');
  return name;
}

function runLabel(runId: string): string {
  runPath('', runId);
  return `blastradius.run=${runId}`;
}

export async function pruneRunVolumes(runId: string, execute = dockerCommand): Promise<void> {
  // Docker only prunes anonymous volumes by default; these workspaces are named.
  const code = await execute(['volume', 'prune', '--all', '--force', '--filter', `label=${runLabel(runId)}`],
    'inherit', AbortSignal.timeout(60_000));
  if (code !== 0) throw new Error(`Docker volume prune failed (exit ${code})`);
}

function bindMount(workspace: string, target: string): string {
  const source = `source=${resolve(workspace)}`;
  return `type=bind,"${source.replaceAll('"', '""')}",target=${target}`;
}

function volumeScript(command: string, workdir: string, syncPaths: SandboxRequest['syncPaths']): string {
  const sync = syncPaths === undefined ? ['cp -a /host/. /work/'] : syncPaths.map((name) => {
    if (!name || name === '.' || name === '..' || name.includes('/')) throw new Error('Expected a top-level sync path');
    return `cp -a -- ${shellQuote(`/host/${name}`)} /work/`;
  });
  return [...sync, `cd -- ${shellQuote(workdir)}`, command].join('\n');
}

function dockerRunArgs(name: string, image: string, request: SandboxRequest): string[] {
  const { workspace, cwd = '.', command, timeoutSeconds, volume, syncPaths } = request;
  const workdir = posix.join('/work', cwd);
  if (workdir !== '/work' && !workdir.startsWith('/work/')) throw new Error('Sandbox cwd must be inside /work');
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  const user = uid === undefined || gid === undefined ? undefined : `${uid}:${gid}`;
  const ownership = user === undefined ? [] : ['--user', volume === undefined ? user : '0:0', '--env', 'HOME=/tmp'];
  const mounts = volume === undefined ? ['--mount', bindMount(workspace, '/work')] : [
    '--mount', `type=volume,source=${volumeName(volume)},target=/work`, '--mount', bindMount(workspace, '/host'),
    '--env', 'BLASTRADIUS_HOST=/host',
  ];
  let script = volume === undefined ? command : volumeScript(command, workdir, syncPaths);
  if (volume !== undefined && user !== undefined) {
    // Named volumes start owned by root. Only bootstrap ownership as root, then sync and run as the host user.
    script = `chown -- ${user} /work\nexec setpriv --reuid ${uid} --regid ${gid} --clear-groups bash -ec ${shellQuote(script)}`;
  }
  return ['run', '--rm', '--init', '--name', name, '--cpus', '2', '--memory', '4g', '--pids-limit', '512',
    ...ownership, '--security-opt', 'no-new-privileges', ...mounts, '--workdir', volume === undefined ? workdir : '/work', image,
    // The timeout inside the container also bounds orphaned work if the host process is killed.
    'timeout', '--signal=KILL', `${timeoutSeconds + 5}s`, 'bash', '-ec', script];
}

export function dockerSandbox(runId: string, image = DEFAULT_DOCKER_IMAGE, execute = dockerCommand): SandboxRunner {
  const label = runLabel(runId);
  if (image.startsWith('-')) throw new Error('Invalid Docker image');
  return {
    async hasVolume(name) {
      return await execute(['volume', 'inspect', volumeName(name)], 'ignore', AbortSignal.timeout(15_000)) === 0;
    },
    async removeVolume(name) {
      await remove(['volume', 'rm', '-f', volumeName(name)]);
    },
    async run(request) {
      const { volume, logPath, timeoutSeconds } = request;
      const name = `blastradius-${runId}-${randomBytes(6).toString('hex')}`;
      const args = dockerRunArgs(name, image, request);
      await mkdir(dirname(logPath), { recursive: true });
      const output = await open(logPath, 'w');
      const started = performance.now();
      const deadline = AbortSignal.timeout(timeoutSeconds * 1_000);
      let exitCode: number | null = null;
      let status: SandboxResult['status'];
      try {
        if (volume !== undefined) {
          const created = await execute(['volume', 'create', '--label', label, volume], 'ignore', deadline);
          if (created !== 0) throw new Error(`Docker volume create failed (exit ${created})`);
        }
        exitCode = await execute(args, output.fd, deadline);
        status = exitCode === 0 ? 'pass' : exitCode === 125 || exitCode === null ? 'infra-error' : 'fail';
      } catch (error) {
        status = 'infra-error';
        if (!deadline.aborted) await output.writeFile(`${String(error)}\n`);
      } finally {
        if (deadline.aborted) status = 'timeout';
        // --rm covers normal exits; force removal also kills the container on client timeout.
        await remove(['rm', '-f', name]);
        await output.close();
      }
      return { status, exitCode, durationMs: Math.round(performance.now() - started), logTail: await tail(logPath) };
    },
  };

  async function remove(args: string[]): Promise<void> {
    try {
      await execute(args, 'ignore', AbortSignal.timeout(15_000));
    } catch {
      // Docker may be unavailable. Containers also have --rm and an in-container deadline.
    }
  }
}
