import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { accessSync, constants, createReadStream, realpathSync, statSync } from 'node:fs';
import { mkdir, open } from 'node:fs/promises';
import { dirname, posix, resolve, win32 } from 'node:path';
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
  /** Container memory limit; 4 GB unless a project needs more. */
  memoryGb?: number;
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

type DockerLaunch = (executable: string, ...args: Parameters<DockerCommand>) => ReturnType<DockerCommand>;

function executableFile(candidate: string): string | undefined {
  try {
    const path = realpathSync(candidate);
    if (!statSync(path).isFile()) return undefined;
    accessSync(path, constants.X_OK);
    return path;
  } catch { return undefined; }
}

export function resolveDockerExecutable(env = process.env, platform = process.platform, find = executableFile): string {
  const windows = platform === 'win32';
  const path = windows ? win32 : posix;
  const absolute = (value: string) => path.isAbsolute(value) && (!windows || path.parse(value).root.length > 1);
  const override = env.BLASTRADIUS_DOCKER;
  if (override !== undefined) {
    if (!absolute(override)) throw new Error('BLASTRADIUS_DOCKER must be an absolute executable path');
    const executable = find(override);
    if (!executable) throw new Error('BLASTRADIUS_DOCKER does not point to an executable file');
    return executable;
  }
  const standard = windows
    ? [win32.join(env.ProgramFiles || 'C:\\Program Files', 'Docker', 'Docker', 'resources', 'bin')]
    : ['/usr/bin', '/usr/local/bin'];
  const fallback = (env.PATH ?? env.Path ?? '').split(path.delimiter).map((entry) => entry.replace(/^"|"$/g, ''));
  const name = windows ? 'docker.exe' : 'docker';
  for (const dir of new Set([...standard, ...fallback])) {
    if (!absolute(dir)) continue;
    const executable = find(path.join(dir, name));
    if (executable) return executable;
  }
  throw new Error('Docker executable not found; install Docker or set BLASTRADIUS_DOCKER to its absolute path');
}

const launchDocker: DockerLaunch = (executable, args, fd, signal) => new Promise((resolveExit, reject) => {
  const child = spawn(executable, args, { stdio: ['ignore', fd, fd], signal, windowsHide: true });
  child.once('error', reject);
  child.once('close', resolveExit);
});

export function createDockerCommand(resolveExecutable = resolveDockerExecutable, launch = launchDocker): DockerCommand {
  let executable: Promise<string> | undefined;
  return async (...args) => launch(await (executable ??= Promise.resolve().then(() => resolveExecutable())), ...args);
}

const dockerCommand = createDockerCommand();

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
    'inherit', AbortSignal.timeout(15 * 60_000));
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

// CI=true keeps test runners out of watch mode. Corepack provides the pnpm/yarn version each project pins.
// npm retries flaky registry connections itself and stays quiet about funding, audits and updates.
const sandboxEnv = ['CI=true', 'COREPACK_ENABLE_DOWNLOAD_PROMPT=0', 'COREPACK_ENABLE_STRICT=0', 'npm_config_fetch_retries=5',
  'npm_config_fetch_retry_mintimeout=20000', 'npm_config_fetch_retry_maxtimeout=120000', 'npm_config_update_notifier=false',
  'npm_config_fund=false', 'npm_config_audit=false',
  // New pnpm versions refuse a dependency's build script unless it is approved; older projects expect it to run.
  'pnpm_config_dangerously_allow_all_builds=true', 'npm_config_dangerously_allow_all_builds=true',
  // Task runners key results on sources and lockfiles, so a swapped library looks unchanged. Never replay a result.
  'TURBO_FORCE=true', 'WIREIT_CACHE=none', 'NX_SKIP_NX_CACHE=true', 'NX_DAEMON=false'].flatMap((pair) => ['--env', pair]);

// Downloads are shared by every job and comparison, so a slow connection fetches each package once. Package managers
// verify what they read from these stores against the lockfile. The volume carries no run label, so it is never pruned.
const cacheVolume = 'blastradius-cache';
const cacheEnv = ['npm_config_cache=/cache/npm', 'npm_config_store_dir=/cache/pnpm', 'pnpm_config_store_dir=/cache/pnpm', 'YARN_CACHE_FOLDER=/cache/yarn',
  'YARN_GLOBAL_FOLDER=/cache/yarn-berry', 'BUN_INSTALL_CACHE_DIR=/cache/bun', 'PLAYWRIGHT_BROWSERS_PATH=/cache/playwright', 'COREPACK_HOME=/cache/corepack'].flatMap((pair) => ['--env', pair]);

// Put pnpm and yarn shims on PATH so lifecycle scripts like `pnpm run build` resolve inside installs and tests.
const corepackShims = 'if command -v corepack >/dev/null; then mkdir -p /tmp/br-bin && corepack enable --install-directory /tmp/br-bin >/dev/null 2>&1 || true; fi; export PATH="/tmp/br-bin:$PATH"';

function dockerRunArgs(name: string, image: string, request: SandboxRequest, cpus: number): string[] {
  const { workspace, cwd = '.', command, timeoutSeconds, volume, syncPaths } = request;
  const workdir = posix.join('/work', cwd);
  if (workdir !== '/work' && !workdir.startsWith('/work/')) throw new Error('Sandbox cwd must be inside /work');
  // Windows has no uid; use the image's unprivileged `node` user, because suites that test permissions fail as root.
  const uid = process.getuid?.() ?? (volume === undefined ? undefined : 1000);
  const gid = process.getgid?.() ?? (volume === undefined ? undefined : 1000);
  const user = uid === undefined || gid === undefined ? undefined : `${uid}:${gid}`;
  const ownership = user === undefined ? [] : ['--user', volume === undefined ? user : '0:0', '--env', 'HOME=/tmp'];
  const mounts = volume === undefined ? ['--mount', bindMount(workspace, '/work')] : [
    '--mount', `type=volume,source=${volumeName(volume)},target=/work`, '--mount', bindMount(workspace, '/host'),
    '--env', 'BLASTRADIUS_HOST=/host', '--mount', `type=volume,source=${cacheVolume},target=/cache`, ...cacheEnv,
  ];
  let script = `${corepackShims}\n${volume === undefined ? command : volumeScript(command, workdir, syncPaths)}`;
  if (volume !== undefined && user !== undefined) {
    // Named volumes start owned by root. Only bootstrap ownership as root, then sync and run as the host user.
    script = `chown -- ${user} /work /cache\nfind /cache -mindepth 1 -maxdepth 2 -user root -exec chown -R ${user} {} +\nexec setpriv --reuid ${uid} --regid ${gid} --clear-groups bash -ec ${shellQuote(script)}`;
  }
  return ['run', '--rm', '--init', '--name', name, '--cpus', String(cpus), '--memory', `${request.memoryGb ?? 4}g`, '--pids-limit', '4096',
    ...ownership, ...sandboxEnv, '--security-opt', 'no-new-privileges', ...mounts, '--workdir', volume === undefined ? workdir : '/work', image,
    // The timeout inside the container also bounds orphaned work if the host process is killed.
    'timeout', '--signal=KILL', `${timeoutSeconds + 5}s`, 'bash', '-ec', script];
}

export function dockerSandbox(runId: string, image = DEFAULT_DOCKER_IMAGE, execute = dockerCommand, cpus = 2): SandboxRunner {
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
      const args = dockerRunArgs(name, image, request, cpus);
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
