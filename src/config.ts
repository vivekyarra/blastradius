import { readFile } from 'node:fs/promises';
import { z } from 'zod';

export const DEFAULT_CONFIG_PATH = 'blastradius.config.json';

const nonempty = z.string().trim().min(1);
const npmName = z.string().max(214).regex(/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/, 'Expected an npm package name');
const repoUrl = z.url({ protocol: /^(?:https?|ssh|git)$/ });
export const DEFAULT_AGENT_MODEL = 'gpt-5.6-terra';
export const DEFAULT_FORK_REPO = 'https://github.com/vivekyarra/fast-xml-parser.git';
export const DEFAULT_LIBRARY_PROJECT = 'vivekyarra_fast-xml-parser';
const githubFork = z.string().regex(/^https:\/\/github\.com\/[\w-]+\/[\w.-]+(?:\.git)?\/?$/, 'Expected a GitHub HTTPS repository URL');

export const DEFAULT_DOCKER_IMAGE = 'node:22-bookworm';

export const dependentSchema = z.strictObject({
  npmName,
  repoUrl,
  ref: nonempty.optional(),
  subdirectory: nonempty.refine((value) => value.split('/').every((part) =>
    part !== '' && part !== '.' && part !== '..' && !/[\\:\x00-\x1f]/.test(part)), 'Expected a relative repository path').optional(),
  sparse: z.boolean().optional(),
  setup: z.array(nonempty).optional(),
  testCommand: nonempty.optional(),
  skip: nonempty.optional(),
  testTimeoutSeconds: z.int().positive().optional(),
  buildTimeoutSeconds: z.int().positive().optional(),
  /** Container memory for a project whose own build needs more than the default 4 GB. */
  memoryGb: z.int().min(1).max(16).optional(),
  /** Use another Node major that the sandbox image provides in /opt/node<major>. */
  nodeMajor: z.int().positive().optional(),
  weeklyDownloads: z.int().nonnegative().optional(),
}).refine(({ sparse, subdirectory }) => !sparse || subdirectory !== undefined, {
  path: ['subdirectory'], message: 'Sparse checkout requires a subdirectory',
});
export type Dependent = z.infer<typeof dependentSchema>;

const targetSchema = z.strictObject({
  npmName,
  repoUrl,
  baselineRef: nonempty,
  candidateRef: nonempty,
  forkRepoUrl: githubFork.optional(),
  /** The commit of each dependent to test for this comparison, so a backtest sees projects as they were then. Null: it did not exist yet. */
  dependentRefs: z.record(z.string(), z.union([nonempty, z.strictObject({ ref: nonempty, testCommand: nonempty }), z.null()])).optional(),
});

const fileSchema = z.strictObject({
  target: targetSchema,
  targets: z.array(targetSchema).min(1).optional(),
  agents: z.strictObject({ model: nonempty }).optional(),
  dependents: z.array(dependentSchema),
  runner: z.strictObject({
    parallelism: z.int().positive(),
    testTimeoutSeconds: z.int().positive(),
    buildTimeoutSeconds: z.int().positive().default(900),
    flakeReruns: z.int().nonnegative(),
    cpus: z.int().positive().optional(),
    dockerImage: nonempty.regex(/^[a-z0-9][a-z0-9./:_@-]*$/i).optional(),
  }),
  paths: z.strictObject({
    runsDir: nonempty,
    stateDir: nonempty,
  }),
  sonar: z.strictObject({
    organization: nonempty,
    projectKey: nonempty,
    libraryProjectKey: nonempty.optional(),
  }),
});

export const configSchema = z.preprocess((data) => {
  if (typeof data === 'object' && data !== null && !('target' in data) && 'targets' in data && Array.isArray(data.targets)) {
    const targets: unknown[] = data.targets;
    return { ...data, target: targets[0] };
  }
  return data;
}, fileSchema);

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
