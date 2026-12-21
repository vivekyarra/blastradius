import { createHash } from 'node:crypto';
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import {
  createWorkQueue, type JsonObject, type JsonValue, type LeasedWork, type WorkQueueItem,
  type WorkQueueItemState, type WorkQueueOptions,
} from '@future-agi/omega-core';
import { isMissingFile, writeJsonAtomic } from './atomic.js';
import { runPath } from './run-path.js';

export type JobQueueOptions = Pick<WorkQueueOptions, 'now' | 'leaseVisibilityMs'> & {
  maxRetries?: number;
  /** Only enable when taking over an exclusive run whose previous worker has stopped. */
  reclaimInterrupted?: boolean;
};

type Counts = Record<WorkQueueItemState, number>;

function countItems(items: readonly WorkQueueItem[]): Counts {
  const counts = { queued: 0, leased: 0, done: 0, failed: 0, dead: 0 };
  for (const { state } of items) counts[state]++;
  return counts;
}

export function readQueueCounts(stateDir: string, runId: string): Counts {
  return countItems(createWorkQueue({ filePath: runPath(stateDir, runId, 'queue.jsonl') }).list());
}

export async function openJobQueue(
  { stateDir, runsDir }: { stateDir: string; runsDir: string }, runId: string,
  { maxRetries = 2, now = Date.now, leaseVisibilityMs, reclaimInterrupted = false }: JobQueueOptions = {},
) {
  const resultsDir = runPath(runsDir, runId, 'results');
  const queue = createWorkQueue({ filePath: runPath(stateDir, runId, 'queue.jsonl'), now, leaseVisibilityMs });
  const keys = new Set(queue.list().map((item) => item.idempotencyKey));

  function resultPath(key: string): string {
    const safeKey = createHash('sha256').update(key).digest('hex');
    return join(resultsDir, `${safeKey}.json`);
  }

  async function restoreResult(item: WorkQueueItem): Promise<void> {
    const value = item.result?.value;
    if (value === undefined) return;
    const path = resultPath(item.idempotencyKey);
    try {
      await access(path);
    } catch (error) {
      if (!isMissingFile(error)) throw error;
      await writeJsonAtomic(path, value);
    }
  }

  const openedAt = { now: now() };
  queue.expireLeases(openedAt);
  if (reclaimInterrupted) {
    for (const { leaseId } of queue.list({ state: 'leased' })) {
      if (leaseId !== undefined) queue.fail(leaseId, 'Crew stopped before completing this job', openedAt);
    }
  }
  for (const item of queue.list({ state: 'done' })) await restoreResult(item);

  return {
    enqueueOnce(jobKey: string, payload: JsonObject): void {
      if (keys.has(jobKey)) return;
      // Omega dead-letters on attempts > maxAttempts, so this is the retry count.
      queue.enqueue({ idempotencyKey: jobKey, kind: 'dependent', payload, maxAttempts: maxRetries });
      keys.add(jobKey);
    },
    lease(): LeasedWork | undefined {
      return queue.lease(`blastradius-${process.pid}`);
    },
    renewEveryMs: Math.max(1, Math.floor((leaseVisibilityMs ?? 30_000) / 3)),
    renew(lease: LeasedWork): void {
      queue.renewLease(lease.leaseId);
    },
    async complete(lease: LeasedWork, result: JsonValue): Promise<void> {
      // The ack is authoritative. If killed before the file is published, opening repairs it.
      const item = queue.complete(lease.leaseId, { result: { value: result } });
      await writeJsonAtomic(resultPath(item.idempotencyKey), result);
    },
    fail(lease: LeasedWork, error: unknown): WorkQueueItem {
      return queue.fail(lease.leaseId, error instanceof Error ? error.message : String(error));
    },
    pending(): readonly WorkQueueItem[] {
      queue.expireLeases();
      return queue.list().filter(({ state }) => state === 'queued' || state === 'leased');
    },
    results(): JsonValue[] {
      return queue.list({ state: 'done' }).flatMap(({ result }) => result?.value === undefined ? [] : [result.value]);
    },
    counts(): Counts {
      queue.expireLeases();
      return countItems(queue.list());
    },
  };
}

export type JobQueue = Awaited<ReturnType<typeof openJobQueue>>;
