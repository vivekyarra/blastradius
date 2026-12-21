import { readFile } from 'node:fs/promises';
import { z } from 'zod';

export const DEFAULT_CONFIG_PATH = 'blastradius.config.json';

const nonempty = z.string().trim().min(1);
const npmName = z.string().max(214).regex(/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/, 'Expected an npm package name');
const repoUrl = z.url({ protocol: /^(?:https?|ssh|git)$/ });

export const configSchema = z.strictObject({
  target: z.strictObject({
    npmName,
    repoUrl,
    baselineRef: nonempty,
    candidateRef: nonempty,
  }),
  dependents: z.array(z.strictObject({
    npmName,
    repoUrl,
    subdirectory: nonempty.optional(),
    testCommand: nonempty.optional(),
    skip: nonempty.optional(),
  })),
  runner: z.strictObject({
    parallelism: z.int().positive(),
    testTimeoutSeconds: z.int().positive(),
    flakeReruns: z.int().nonnegative(),
  }),
  paths: z.strictObject({
    runsDir: nonempty,
    stateDir: nonempty,
  }),
  sonar: z.strictObject({
    organization: nonempty,
    projectKey: nonempty,
  }),
});

type FileConfig = z.infer<typeof configSchema>;
export type Config = Omit<FileConfig, 'sonar'> & {
  sonar: FileConfig['sonar'] & { token: string | undefined };
};

function issueLines(issue: z.ZodIssue): string[] {
  if (issue.code === 'unrecognized_keys') {
    return issue.keys.map((key) => `${[...issue.path, key].join('.')}: Unknown field`);
  }
  return [`${issue.path.join('.') || '(root)'}: ${issue.message}`];
}

export async function loadConfig(path = DEFAULT_CONFIG_PATH): Promise<Config> {
  const text = await readFile(path, 'utf8');
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    // Native parser messages can echo the file contents.
    throw new Error(`Invalid JSON in ${path}`);
  }

  const result = configSchema.safeParse(data);
  if (!result.success) {
    throw new Error(`Invalid config in ${path}:\n${result.error.issues.flatMap(issueLines).join('\n')}`);
  }

  return {
    ...result.data,
    sonar: { ...result.data.sonar, token: process.env.SONAR_TOKEN },
  };
}
