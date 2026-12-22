// This module is copied as standalone JavaScript into the sandbox. Keep imports to Node built-ins.
import { spawn } from 'node:child_process';
import { readdir, realpath, rm, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** Follow in-workspace aliases once, including links into pnpm's virtual store. */
export async function findInstalledCopies(root: string, target: string): Promise<string[]> {
  const workspace = await realpath(root);
  const packageParts = target.split('/');
  const visited = new Set<string>();
  const copies = new Set<string>();
  const pending = [{ path: workspace, logical: [] as string[] }];
  for (let entry = pending.pop(); entry !== undefined; entry = pending.pop()) {
    const { path, logical } = entry;
    if (logical.at(-packageParts.length - 1) === 'node_modules' &&
        logical.slice(-packageParts.length).join('/') === target) copies.add(path);
    if (visited.has(path)) continue;
    visited.add(path);
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (entry.name === '.git') continue;
      const child = join(path, entry.name);
      if (entry.isDirectory()) pending.push({ path: child, logical: [...logical, entry.name] });
      else if (entry.isSymbolicLink()) {
        try {
          const actual = await realpath(child);
          if (inside(workspace, actual) && (await stat(actual)).isDirectory()) {
            pending.push({ path: actual, logical: [...logical, entry.name] });
          }
        } catch (error) {
          if (!(error instanceof Error && 'code' in error && ['ENOENT', 'ELOOP'].includes(String(error.code)))) throw error;
        }
      }
    }
  }
  // Replace descendants before an npm install in the parent can prune them.
  return [...copies].sort((a, b) => b.length - a.length || a.localeCompare(b));
}

export class NotADependentError extends Error {}

export type InjectionCommand = (cwd: string, program: string, args: string[]) => Promise<void>;

const run: InjectionCommand = async (cwd, program, args) => {
  // Stream output directly to Docker, including npm diagnostics on failure.
  const child = spawn(program, args, { cwd, stdio: 'inherit', env: { ...process.env, npm_config_workspaces: 'false' } });
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolve() : reject(new Error(`${program} failed (${code}) in ${cwd}`)));
  });
};

export async function injectPackage(root: string, target: string, tarball: string, execute: InjectionCommand = run): Promise<void> {
  const copies = await findInstalledCopies(root, target);
  if (copies.length === 0) throw new NotADependentError(`No installed copies of ${target} in the dependent`);
  const workspace = await realpath(root);
  for (const copy of copies) {
    // A parent's npm install can prune a descendant; do not follow a replaced path outside the workspace.
    const actual = await realpath(copy);
    if (actual !== copy || !inside(workspace, actual)) throw new Error(`Installed package moved: ${copy}`);
    for (const item of await readdir(copy)) {
      // Keep manager-owned nested copies/links until npm reconciles this package's dependencies.
      if (item !== 'node_modules') await rm(join(copy, item), { recursive: true, force: true });
    }
    await execute(copy, 'tar', ['-xzf', tarball, '--strip-components=1', '--no-same-owner']);
    const install = (freshness: string) => execute(copy, 'npm',
      ['install', '--omit=dev', '--ignore-scripts', '--no-package-lock', freshness, '--no-audit', '--no-fund']);
    // The same few packages are installed at every swap; asking the registry about them again took longer than most test suites.
    // A package published during the night is missing from the saved lists, so a failed install asks the registry once.
    await install('--prefer-offline').catch(() => install('--prefer-online'));
  }
}

const [program, root, target, tarball] = process.argv.slice(1);
if (program && pathToFileURL(program).href === import.meta.url) {
  if (!root || !target || !tarball) throw new Error('Expected checkout, package name and tarball');
  try {
    await injectPackage(root, target, tarball);
  } catch (error) {
    if (!(error instanceof NotADependentError)) throw error;
    // Distinct exit code (kept in sync with NOT_A_DEPENDENT_EXIT): the dependent never installs the target.
    console.error(error.message);
    process.exit(78);
  }
}
