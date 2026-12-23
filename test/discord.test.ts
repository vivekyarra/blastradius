import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  assert.match(embed?.fields[1]?.value ?? '', /v1: passes 2 of 2\nv2: fails 3 of 3\nWith the fix: \[passes · fix PR #9\]\(https:\/\/github\.com\/o\/r\/pull\/9\)/);
  assert.equal(embed?.fields.at(-1)?.name, 'Fixes');
  const unproven = discordMessage({ ...digest, fixes: { proven: 0, total: 1 }, rows: [{ ...row('app'), fixed: 'not tested', pr: undefined }] });
  assert.equal(unproven.embeds[0]?.fields.some(({ name }) => name === 'Fixes'), false);
  assert.deepEqual(unproven.allowed_mentions, { parse: [] });
});

test('keeps a long list inside the limits of Discord', () => {
  const [embed] = discordMessage({ ...digest, rows: Array.from({ length: 40 }, (_, i) => row(`app-${i}`)) }).embeds;
  assert.ok((embed?.fields.length ?? 99) <= 25);
  assert.ok(embed?.fields.some(({ name }) => name === '30 more'));
});

test('attaches the full report, and explains a refusal without the address', async () => {
  const path = join(await mkdtemp(join(tmpdir(), 'discord-')), 'morning-report.html');
  await writeFile(path, '<html>report</html>');
  let sent: FormData | undefined;
  await postReport(digest, path, new URL(hook), async (_url, init) => { sent = init?.body as FormData; return new Response(null, { status: 204 }); });
  assert.equal(await (sent?.get('files[0]') as File).text(), '<html>report</html>');
  assert.match(String(sent?.get('payload_json')), /BlastRadius/);
  await assert.rejects(postReport(digest, path, new URL(hook), async () => new Response(null, { status: 404 })), /HTTP 404/);
  await assert.rejects(postReport(digest, path, new URL(hook), async () => { throw new Error(hook); }), (error: Error) => !error.message.includes('secret'));
});
