import { setTimeout as delay } from 'node:timers/promises';

const endpoints = ['https://github.com', 'https://registry.npmjs.org/-/ping', 'https://one.one.one.one'];
const confirmations = 4;
const maxRepeats = 3;

/** Online means any well-known host answers at all; an HTTP error still proves the connection works. */
export async function probeNetwork(request: typeof fetch = fetch): Promise<boolean> {
  const answers = await Promise.all(endpoints.map((url) =>
    request(url, { method: 'HEAD', signal: AbortSignal.timeout(10_000) }).then(() => true, () => false)));
  return answers.some(Boolean);
}

type Options = { probe?: () => Promise<boolean>; now?: () => number; sleep?: (ms: number) => Promise<unknown>; report?: (event: string, detail?: string) => void };

/**
 * Remembers when the connection was down, so work an outage touched can be redone instead of being recorded as a result.
 * A busy connection also makes single probes fail, so only about a minute without any answer counts as an outage.
 */
export class NetworkGuard {
  #lastOffline = -Infinity;
  #downSince: number | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;
  readonly #probe; readonly #now; readonly #sleep;
  report: (event: string, detail?: string) => void;

  constructor({ probe = probeNetwork, now = Date.now, sleep = delay, report = () => { /* set by the run */ } }: Options = {}) {
    this.#probe = probe; this.#now = now; this.#sleep = sleep; this.report = report;
  }

  watch(everyMs = 30_000): void {
    this.#timer ??= setInterval(() => { void this.check(); }, everyMs).unref();
  }

  stop(): void {
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  async check(): Promise<boolean> {
    let online = await this.#probe();
    // Once down, a single answer is enough to be back; going down needs every confirmation to fail.
    for (let i = 1; !online && this.#downSince === undefined && i < confirmations; i++) {
      await this.#sleep(10_000);
      online = await this.#probe();
    }
    if (!online) {
      this.#lastOffline = this.#now();
      if (this.#downSince === undefined) { this.#downSince = this.#lastOffline; this.report('network.lost'); }
    } else if (this.#downSince !== undefined) {
      this.#lastOffline = this.#now();
      const minutes = Math.round((this.#lastOffline - this.#downSince) / 60_000);
      this.#downSince = undefined;
      this.report('network.restored', `after ${minutes} min`);
    }
    return online;
  }

  /** Resolves once the connection works. */
  async ready(): Promise<void> {
    while (!await this.check()) await this.#sleep(20_000);
  }

  /** Run something again when an outage could have caused its unsatisfactory outcome, a few times at most. */
  async shield<T>(work: () => Promise<T>, satisfied: (value: T) => boolean): Promise<T> {
    for (let repeats = 0; ; repeats++) {
      await this.ready();
      const started = this.#now();
      let outcome: { value: T } | { error: unknown };
      try { outcome = { value: await work() }; } catch (error) { outcome = { error }; }
      if ('value' in outcome && satisfied(outcome.value)) return outcome.value;
      await this.check();
      if (this.#lastOffline > started && repeats < maxRepeats) { this.report('work.repeated', 'the connection dropped while it ran'); continue; }
      if ('error' in outcome) throw outcome.error;
      return outcome.value;
    }
  }
}

export function shielded<T>(network: NetworkGuard | undefined, work: () => Promise<T>, satisfied: (value: T) => boolean): Promise<T> {
  return network === undefined ? work() : network.shield(work, satisfied);
}
