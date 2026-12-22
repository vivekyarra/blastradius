import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NetworkGuard, probeNetwork, shielded } from '../src/state/network.js';

function guard(offline: (now: number) => boolean) {
  const clock = { now: 0 };
  const events: string[] = [];
  const network = new NetworkGuard({ now: () => clock.now, async sleep(ms) { clock.now += ms; }, async probe() { return !offline(clock.now); },
    report: (event, detail) => { events.push(detail ? `${event} ${detail}` : event); } });
  return { clock, events, network };
}

test('an outage pauses the work and repeats what it touched, instead of recording a failure', async () => {
  const { clock, events, network } = guard((now) => now >= 1_000 && now < 600_000);
  let runs = 0;
  const verdict = await network.shield(async () => { runs++; clock.now += 2_000; return runs === 1 ? 'infra-error' : 'compatible'; }, (value) => value === 'compatible');
  assert.equal(verdict, 'compatible');
  assert.equal(runs, 2);
  assert.ok(clock.now >= 600_000, 'the second run must wait for the connection');
  assert.deepEqual(events, ['network.lost', 'work.repeated the connection dropped while it ran', 'network.restored after 10 min']);
});

test('errors during an outage are repeated, but real failures and errors stand when the network was fine', async () => {
  const { clock, network } = guard((now) => now >= 1_000 && now < 60_000);
  let runs = 0;
  assert.equal(await network.shield(async () => { if (++runs === 1) { clock.now += 2_000; throw new Error('offline'); } return 'ok'; }, () => true), 'ok');
  assert.equal(await network.shield(async () => 'newly-broken', (value) => value === 'compatible'), 'newly-broken');
  const flapping = guard((now) => now % 200_000 > 100_000);
  let repeats = 0;
  assert.equal(await flapping.network.shield(async () => { repeats++; flapping.clock.now += 150_000; return 'timeout'; }, () => false), 'timeout');
  assert.ok(repeats <= 4, 'an unstable connection must never repeat work forever');
  await assert.rejects(network.shield(async () => { throw new Error('real bug'); }, () => true), /real bug/);
  await assert.rejects(shielded(undefined, async () => { throw new Error('unguarded'); }, () => true), /unguarded/);
});

test('a few failed probes on a busy connection are not an outage, and an HTTP error still means online', async () => {
  let probes = 0;
  const events: string[] = [];
  const network = new NetworkGuard({ async sleep() {}, async probe() { return ++probes > 3; }, report: (event) => { events.push(event); } });
  assert.equal(await network.check(), true);
  assert.deepEqual(events, []);
  assert.equal(await probeNetwork(async () => new Response(null, { status: 503 })), true);
  assert.equal(await probeNetwork(async (url) => { if (!String(url).includes('npmjs')) throw new Error('slow'); return new Response(); }), true);
  assert.equal(await probeNetwork(async () => { throw new Error('dns'); }), false);
});
