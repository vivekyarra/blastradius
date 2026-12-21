import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { Config } from '../config.js';
import { workspaceVolume, type SandboxRunner } from '../runner/docker.js';
import { exists, readJson, writeJsonAtomic } from '../state/atomic.js';
import { runPath } from '../state/run-path.js';
import { git, type Git } from './git.js';

export type PackedLibrary = { ref: string; sha: string; builtBundle: boolean; tarball: string };
export type LibraryCommit = { sha: string; subject: string };
export type CommitDetails = LibraryCommit & { authorDate: string; changedFiles: string[] };

export function parseCommitList(output: string): LibraryCommit[] {
  return output.split(/\r?\n/).filter(Boolean).map((line) => {
    const separator = line.indexOf('\0');
    if (separator < 0) throw new Error('Invalid git rev-list output');
    return { sha: line.slice(0, separator), subject: line.slice(separator + 1) };
  });
}

function hasBundle(manifest: { scripts?: { bundle?: unknown } } | undefined): boolean {
  return typeof manifest?.scripts?.bundle === 'string';
}

export function libraryDirectory(config: Config) {
  const root = resolve(config.paths.stateDir, 'library');
  if (!config.targets) return root;
  const identity = JSON.stringify([config.target.repoUrl, config.target.forkRepoUrl, config.runner.dockerImage]);
  return join(root, createHash('sha256').update(identity).digest('hex'));
}

export function libraryPacker(config: Config, runId: string, sandbox: SandboxRunner, runGit: Git = git) {
  const dir = libraryDirectory(config);
  const repo = join(dir, 'repo');
  const tarballs = join(dir, 'tarballs');
  let ready: Promise<void> | undefined;
  const packing = new Map<string, Promise<Omit<PackedLibrary, 'ref'>>>();

  async function prepare(): Promise<void> {
    await mkdir(dir, { recursive: true });
    if (!(await exists(repo))) {
      // A killed clone must never leave an incomplete repository at the shared path.
      const staging = await mkdtemp(join(dir, 'clone-'));
      const clone = join(staging, 'repo');
      try {
        await runGit(dir, 'clone', '--bare', '--', config.target.repoUrl, clone);
        try {
          await rename(clone, repo);
          return;
        } catch (error) {
          if (!(await exists(repo))) throw error;
        }
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
    }
    await runGit(repo, 'fetch', '--tags', 'origin', '+refs/heads/*:refs/heads/*');
  }

  async function commit(ref: string): Promise<string> {
    await (ready ??= prepare());
    const sha = (await runGit(repo, 'rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`)).trim();
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) throw new Error('Git did not resolve a full commit SHA');
    return sha;
  }

  async function pack(ref: string, sha: string): Promise<Omit<PackedLibrary, 'ref'>> {
    const tarball = join(tarballs, `${sha}.tgz`);
    const metadata = join(tarballs, `${sha}.json`);
    if (await exists(tarball)) {
      const saved = await readJson<{ builtBundle: boolean }>(metadata);
      const builtBundle = saved?.builtBundle ?? hasBundle(JSON.parse(await runGit(repo, 'show', `${sha}:package.json`)));
      return { sha, builtBundle, tarball };
    }

    await mkdir(tarballs, { recursive: true });
    const workspace = await mkdtemp(join(dir, 'pack-'));
    const checkout = join(workspace, 'checkout');
    const volume = workspaceVolume(runId, workspace);
    try {
      await runGit(repo, 'worktree', 'add', '--detach', checkout, sha);
      try {
        const manifest = await readJson<{ scripts?: { bundle?: unknown } }>(join(checkout, 'package.json'));
        const builtBundle = hasBundle(manifest);
        const install = await exists(join(checkout, 'package-lock.json')) || await exists(join(checkout, 'npm-shrinkwrap.json'))
          ? 'npm ci --ignore-scripts' : 'npm install --ignore-scripts';
        const result = await sandbox.run({
          workspace, volume, cwd: 'checkout', command: [install, ...(builtBundle ? ['npm run bundle'] : []),
            'npm pack --pack-destination "$BLASTRADIUS_HOST"'].join('\n'),
          timeoutSeconds: config.runner.buildTimeoutSeconds,
          logPath: runPath(config.paths.runsDir, runId, 'library', `${sha}.log`),
        });
        if (result.status !== 'pass') throw new Error(`Packing ${ref} (${sha}): ${result.status}\n${result.logTail.join('\n')}`);
        const files = (await readdir(workspace, { withFileTypes: true })).filter((entry) => entry.isFile() && entry.name.endsWith('.tgz'));
        const file = files[0];
        if (files.length !== 1 || file === undefined) throw new Error('Expected exactly one npm pack tarball');
        await writeJsonAtomic(metadata, { ref, sha, builtBundle });
        await rename(join(workspace, file.name), tarball);
        return { sha, builtBundle, tarball };
      } finally {
        await runGit(repo, 'worktree', 'remove', '--force', checkout);
      }
    } finally {
      try {
        await sandbox.removeVolume(volume);
      } finally {
        await rm(workspace, { recursive: true, force: true });
      }
    }
  }

  return {
    repo,
    async details(entry: LibraryCommit): Promise<CommitDetails> {
      const sha = await commit(entry.sha);
      const [date, files] = await Promise.all([
        runGit(repo, 'show', '-s', '--format=%aI', sha),
        runGit(repo, 'diff-tree', '--root', '--first-parent', '-m', '-r', '--no-commit-id', '--name-only', '-z', sha, '--'),
      ]);
      return { ...entry, authorDate: date.trim(), changedFiles: [...new Set(files.split('\0').filter(Boolean))] };
    },
    async packAt(ref: string): Promise<PackedLibrary> {
      const sha = await commit(ref);
      let pending = packing.get(sha);
      if (pending === undefined) {
        pending = pack(ref, sha).finally(() => packing.delete(sha));
        packing.set(sha, pending);
      }
      return { ref, ...await pending };
    },
    async versionAt(ref: string): Promise<string> {
      const manifest: { version?: unknown } = JSON.parse(await runGit(repo, 'show', `${await commit(ref)}:package.json`));
      if (typeof manifest.version !== 'string') throw new Error(`Missing package version at ${ref}`);
      return manifest.version;
    },
    async commitsBetween(baseline: string, candidate: string): Promise<LibraryCommit[]> {
      const [first, last] = await Promise.all([commit(baseline), commit(candidate)]);
      return parseCommitList(await runGit(repo, 'rev-list', '--reverse', '--first-parent',
        '--format=%H%x00%s', '--no-commit-header', `${first}..${last}`));
    },
  };
}
