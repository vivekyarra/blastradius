import { homedir } from 'node:os';
import { join } from 'node:path';
import { codexResponsesTransportFlags, createProviderFromModel, runAgent, structuredResponsesModel, type ModelProvider } from '@future-agi/omega-core';
import { z } from 'zod';
import { DEFAULT_AGENT_MODEL } from '../config.js';
import { readJson } from '../state/atomic.js';

export type CrewAgent = (role: 'judge' | 'fixer' | 'probe', instructions: string, input: string) => Promise<string>;

const credential = z.object({
  authMode: z.enum(['oauth', 'apiKey']), secret: z.string().min(1), expiresAt: z.number().optional(),
  meta: z.object({ chatgptAccountId: z.string().optional() }).optional(),
});
const connect = z.object({ credentials: z.object({ openai: credential.optional() }) });

// Omega CLI 1.9 keeps its connect-store resolver private. Use its persisted OpenAI
// binding and the SDK's shared Codex transport flags without modifying the vault.
export async function resolveOpenAI(model: string, env = process.env, home = homedir()): Promise<ModelProvider> {
  const base = env.OMEGA_HOME?.trim() || join(home, '.omega');
  const profile = env.OMEGA_PROFILE?.trim() ?? '';
  const folder = profile !== 'default' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(profile) ? join(base, 'profiles', profile) : base;
  const path = join(folder, 'connect.json');
  const saved = connect.safeParse(await readJson<unknown>(path).catch(() => undefined));
  const binding = saved.data?.credentials.openai;
  if (binding && binding.authMode === 'oauth' && (binding.expiresAt === undefined || binding.expiresAt > Date.now())) {
    const account = binding.meta?.chatgptAccountId;
    return structuredResponsesModel({ id: model, model, baseUrl: 'https://chatgpt.com/backend-api/codex',
      token: () => binding.secret, ...codexResponsesTransportFlags(model),
      defaultHeaders: { originator: 'codex_cli_rs', 'OpenAI-Beta': 'responses=experimental',
        ...(account ? { 'chatgpt-account-id': account } : {}) },
    });
  }
  const apiKey = binding && binding.authMode === 'apiKey' ? binding.secret : env.OPENAI_API_KEY;
  if (!apiKey) throw new Error('No usable Omega OpenAI login or OPENAI_API_KEY; refresh the login with omega login');
  return createProviderFromModel(`openai:${model}`, { env: { ...env, OPENAI_API_KEY: apiKey } });
}

export function omegaAgent(model = DEFAULT_AGENT_MODEL, provider = () => resolveOpenAI(model), requested?: () => void): CrewAgent {
  return async (role, instructions, input) => {
    const resolved = await provider();
    requested?.();
    try {
      const result = await runAgent({ name: `BlastRadius ${role}`, instructions, model: resolved.id }, input,
        { providers: [resolved], maxTurns: 1, run: { signal: AbortSignal.timeout(90_000) } });
      if (typeof result.content !== 'string') throw new Error('Expected text');
      return result.content;
    } catch {
      // Vendor error bodies may reflect request data and do not belong in run logs.
      throw new Error(`Omega ${role} model request failed`);
    }
  };
}

export function redact(text: string): string {
  const secrets = Object.entries(process.env).filter(([name, value]) =>
    /(?:TOKEN|API_KEY|PASSWORD|SECRET)/i.test(name) && value && value.length >= 6);
  return secrets.reduce((safe, [, value]) => safe.replaceAll(value ?? '', '[redacted]'), text)
    .replace(/https?:\/\/([^\s/@]+)@/gi, (url: string, userinfo: string) => {
      // The separator needs a nonempty username and password; either may contain colons.
      const colon = userinfo.indexOf(':', 1);
      return colon !== -1 && colon < userinfo.length - 1 ? 'https://[redacted]@' : url;
    })
    .replace(/\bBearer\s+[\w.+/=-]+/gi, 'Bearer [redacted]')
    .replace(/\b(?:gh[pousr]_\w+|github_pat_\w+|sk-[\w-]{12,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g, '[redacted]');
}

export function parseAgentJson(text: string): unknown {
  try { return JSON.parse(text); } catch { /* fall through to the fenced or wrapped object */ }
  // Models sometimes wrap the object in a Markdown fence or a sentence; take the outermost braces.
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try { return JSON.parse(text.slice(start, end + 1)); } catch { return null; }
}
