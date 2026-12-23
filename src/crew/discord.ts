import { plainText } from '../text.js';
import { redact } from './agents.js';
import type { BrokenRow } from './overview.js';

export type Digest = { runId: string; title: string; library: string; baseline: string; candidate: string; numbers: [value: string, label: string][]; rows: BrokenRow[]; fixes: { proven: number; total: number } };
type Field = { name: string; value: string; inline?: boolean };

const shownProjects = 10;
const clip = (text: string, limit: number) => text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
const clean = (text: string) => plainText(redact(text)).replace(/[\\`*_~|<>[\]]/g, '\\$&');

/** Only a Discord webhook address is accepted, so a report cannot be sent to another host by mistake. */
export function webhookUrl(raw: string | undefined): URL | undefined {
  if (!raw?.trim()) return undefined;
  let url: URL | undefined;
  try { url = new URL(raw.trim()); } catch { /* reported below, without the secret */ }
  if (url?.protocol !== 'https:' || !['discord.com', 'discordapp.com'].includes(url.hostname) || !url.pathname.startsWith('/api/webhooks/')) {
    throw new Error('DISCORD_WEBHOOK_URL is not a Discord webhook address');
  }
  return url;
}

export function discordMessage({ runId, title, library, baseline, candidate, numbers, rows, fixes }: Digest) {
  const fields: Field[] = numbers.map(([value, label]) => ({ name: clean(value), value: label, inline: true }));
  const lines = rows.slice(0, shownProjects).map(({ name, before, after, fixed, pr }) =>
    `**${clip(clean(name), 100)}**\n${before} → ${after} → with the fix: ${pr ? `[${fixed}, PR #${pr.number}](${pr.url})` : fixed}`);
  if (rows.length > shownProjects) lines.push(`${rows.length - shownProjects} more in the full report`);
  if (fixes.total > 0 && fixes.proven === fixes.total) {
    fields.push({ name: 'Fixes', value: 'Written by Tirion. The broken projects pass again and the SonarQube quality gate passed. Ready for your review.' });
  }
  return {
    username: 'BlastRadius',
    allowed_mentions: { parse: [] },
    embeds: [{ author: { name: `Morning report · ${library}` }, title: clip(clean(title), 256), description: clip([`${clean(baseline)} → ${clean(candidate)}`, ...lines].join('\n'), 4096), color: rows.length ? 0xff6b57 : 0x2fd08a,
      fields, footer: { text: `Run ${runId}` } }],
  };
}

/** Sends the morning report as one card. */
export async function postReport(digest: Digest, url: URL, send: typeof fetch = fetch): Promise<void> {
  const response = await send(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(discordMessage(digest)), signal: AbortSignal.timeout(30_000) })
    .catch(() => { throw new Error('Discord could not be reached'); });
  if (!response.ok) throw new Error(`Discord did not accept the report: HTTP ${response.status}`);
}
