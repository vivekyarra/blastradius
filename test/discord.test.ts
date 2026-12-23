import assert from 'node:assert/strict';
import { test } from 'node:test';
import { discordMessage, postReport, webhookUrl, type Digest } from '../src/crew/discord.js';

const row = (name: string) => ({ name, before: 'passes 2 of 2', after: 'fails 3 of 3', fixed: 'passes', pr: { number: 9, url: 'https://github.com/o/r/pull/9' } as Digest['rows'][number]['pr'] });
const digest: Digest = { runId: 'night-1', title: 'Shipping v2 would break 1 of 4', library: 'lib', baseline: 'v1', candidate: 'v2',
  numbers: [['1', 'project breaks']], rows: [row('@scope/app')], fixes: { proven: 1, total: 1 } };
const hook = 'https://discord.com/api/webhooks/1/secret';

test('accepts only Discord webhook addresses and never repeats the secret', () => {
  assert.equal(webhookUrl(undefined), undefined);
  assert.equal(webhookUrl('  '), undefined);
  assert.equal(webhookUrl(hook)?.href, hook);
  for (const bad of ['nonsense-secret', 'http://discord.com/api/webhooks/1/secret', 'https://example.com/api/webhooks/1/secret', 'https://discord.com/other/secret']) {
    assert.throws(() => webhookUrl(bad), (error: Error) => !error.message.includes('secret'));
  }
});

test('shows each broken project with its fix, and credits a proven fix only', () => {
  const [embed] = discordMessage(digest).embeds;
  assert.match(embed?.description ?? '', /passes 2 of 2 → fails 3 of 3 → with the fix: \[passes, PR #9\]\(https:\/\/github\.com\/o\/r\/pull\/9\)/);
  assert.equal(embed?.fields.at(-1)?.name, 'Fixes');
  const unproven = discordMessage({ ...digest, fixes: { proven: 0, total: 1 }, rows: [{ ...row('app'), fixed: 'not tested', pr: undefined }] });
  assert.equal(unproven.embeds[0]?.fields.some(({ name }) => name === 'Fixes'), false);
  assert.deepEqual(unproven.allowed_mentions, { parse: [] });
});

test('keeps a long list inside the limits of Discord', () => {
  const [embed] = discordMessage({ ...digest, rows: Array.from({ length: 40 }, (_, i) => row(`app-${i}`)) }).embeds;
  assert.ok((embed?.description.length ?? 9999) <= 4096);
  assert.match(embed?.description ?? '', /30 more in the full report$/);
});

test('sends one card, and explains a refusal without the address', async () => {
  let sent = '';
  await postReport(digest, new URL(hook), async (_url, init) => { sent = String(init?.body); return new Response(null, { status: 204 }); });
  assert.deepEqual(JSON.parse(sent), discordMessage(digest));
  await assert.rejects(postReport(digest, new URL(hook), async () => new Response(null, { status: 404 })), /HTTP 404/);
  await assert.rejects(postReport(digest, new URL(hook), async () => { throw new Error(hook); }), (error: Error) => !error.message.includes('secret'));
});
