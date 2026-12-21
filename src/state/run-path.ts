import { join } from 'node:path';

export function runPath(root: string, runId: string, ...parts: string[]): string {
  if (!/^[a-z0-9][a-z0-9_-]*$/i.test(runId)) throw new Error('Invalid run ID');
  return join(root, runId, ...parts);
}
