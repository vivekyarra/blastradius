import { readFile } from 'node:fs/promises';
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
  for (const { name, before, after, fixed, pr } of rows.slice(0, shownProjects)) {
    const fix = pr ? `[${fixed} · fix PR #${pr.number}](${pr.url})` : fixed;
    fields.push({ name: clip(clean(name), 256), value: clip(`${clean(baseline)}: ${before}\n${clean(candidate)}: ${after}\nWith the fix: ${fix}`, 1024) });
  }
  if (rows.length > shownProjects) fields.push({ name: `${rows.length - shownProjects} more`, value: 'See the attached report.' });
  if (fixes.total > 0 && fixes.proven === fixes.total) {
    fields.push({ name: 'Fixes', value: 'Written by Tirion. The broken projects pass again and the SonarQube quality gate passed. Ready for your review.' });
  }
  return {
    username: 'BlastRadius',
    allowed_mentions: { parse: [] },
    embeds: [{ author: { name: `Morning report · ${library}` }, title: clip(clean(title), 256), color: rows.length ? 0xff6b57 : 0x2fd08a,
      fields, footer: { text: `Run ${runId}` } }],
  };
}

/** Sends the morning report, with the full page attached. */
export async function postReport(digest: Digest, htmlPath: string, url: URL, send: typeof fetch = fetch): Promise<void> {
  const body = new FormData();
  body.set('payload_json', JSON.stringify(discordMessage(digest)));
  body.set('files[0]', new Blob([await readFile(htmlPath)], { type: 'text/html' }), 'morning-report.html');
  const response = await send(url, { method: 'POST', body, signal: AbortSignal.timeout(30_000) })
    .catch(() => { throw new Error('Discord could not be reached'); });
  if (!response.ok) throw new Error(`Discord did not accept the report: HTTP ${response.status}`);
}
