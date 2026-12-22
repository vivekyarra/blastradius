import {
  AgentWorkflowRunner, OmegaRuntime, ToolRegistry, defineWorkflow, inputStep, outputStep, tool, toolStep,
  type AgentWorkflowCheckpoint, type JsonValue,
} from '@future-agi/omega-core';
import type { Config } from '../config.js';
import { readJson, writeJsonAtomic } from '../state/atomic.js';
import { openJobQueue, type JobQueue, type JobQueueOptions } from '../state/job-queue.js';
import { RunLog, type LogAgent } from '../state/run-log.js';
import { shielded, type NetworkGuard } from '../state/network.js';
import { runPath } from '../state/run-path.js';
import { redact } from './agents.js';
import { phaseHandlers } from './handlers.js';

const phases = ['scout', 'matrix', 'judge', 'bisect', 'fix', 'verify', 'report'] as const;
export type Phase = typeof phases[number];

const agents: Record<Phase, LogAgent> = {
  scout: 'scout', matrix: 'runner', judge: 'judge', bisect: 'bisector', fix: 'fixer',
  verify: 'gatekeeper', report: 'herald',
};

export interface PhaseContext {
  config: Config;
  runId: string;
  log: RunLog;
  queue: JobQueue;
  outputs: Readonly<Partial<Record<Phase, JsonValue>>>;
  /** Set for unattended nights, so an internet outage pauses the run instead of deciding results. */
  network?: NetworkGuard | undefined;
}

export type PhaseHandlers = Record<Phase, (context: PhaseContext) => Promise<JsonValue>>;

type CrewOptions = Pick<PhaseContext, 'config' | 'runId' | 'network'> & {
  handlers?: Partial<PhaseHandlers>;
  queueOptions?: Omit<JobQueueOptions, 'reclaimInterrupted'>;
  observe?: (log: RunLog, queue?: JobQueue) => void;
};

const workflow = defineWorkflow({
  id: 'blastradius-crew',
  name: 'BlastRadius crew',
  steps: [
    inputStep(),
    ...phases.map((phase, index) => toolStep(phase, phase, {
      arguments: Object.fromEntries(phases.slice(0, index).map((prior) => [prior, `{{nodes.${prior}.content}}`])),
    })),
    outputStep('final', { inputFrom: 'nodes.report.content' }),
  ],
}).workflow;

function registerTools(context: Omit<PhaseContext, 'outputs'>, handlers: PhaseHandlers): ToolRegistry {
  const { config, runId, log } = context;
  const tools = new ToolRegistry();
  for (const phase of phases) {
    const path = runPath(config.paths.stateDir, runId, 'phases', `${phase}.json`);
    const agent = agents[phase];
    tools.register(tool({
      name: phase,
      description: `Run the BlastRadius ${phase} phase`,
      inputSchema: {},
      execute: async (outputs) => {
        // Bridge the gap between a handler returning and Omega committing its superstep.
        const saved = await readJson<JsonValue>(path);
        if (saved !== undefined) {
          if (!log.history.some((entry) => entry.phase === phase && entry.event === 'finished')) {
            log.append({ agent, phase, event: 'finished' });
          }
          return saved;
        }
        log.append({ agent, phase, event: 'started' });
        try {
          const result = await shielded(context.network, () => handlers[phase]({ ...context, outputs }), () => true);
          await writeJsonAtomic(path, result);
          log.append({ agent, phase, event: 'finished', ...(phase === 'matrix' ? { detail: context.queue.counts() } : {}) });
          return result;
        } catch (error) {
          const detail = redact(error instanceof Error ? error.message : String(error)).split(/\r?\n/, 1)[0]?.slice(0, 300);
          log.append({ agent, phase, event: 'phase.failed', detail });
          throw error;
        }
      },
    }));
  }
  return tools;
}

export async function runCrew(options: CrewOptions) {
  const { network } = options;
  network?.watch();
  try { return await crew(options); } finally { network?.stop(); }
}

async function crew({ config, runId, handlers, queueOptions, observe, network }: CrewOptions) {
  const path = runPath(config.paths.stateDir, runId, 'checkpoint.json');
  const log = new RunLog(config.paths.runsDir, runId);
  observe?.(log);
  if (network) network.report = (event, detail) => { log.append({ agent: 'crew', phase: 'run', event, ...(detail === undefined ? {} : { detail }) }); };
  const checkpoint = await readJson<AgentWorkflowCheckpoint>(path);
  const { testTimeoutSeconds, flakeReruns } = config.runner;
  const queue = await openJobQueue(config.paths, runId, {
    leaseVisibilityMs: testTimeoutSeconds * (2 + flakeReruns) * 1_000 + 30_000,
    ...queueOptions,
    reclaimInterrupted: true,
  });
  observe?.(log, queue);
  const tools = registerTools({ config, runId, log, queue, network }, { ...phaseHandlers, ...handlers });
  const runner = new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ tools }),
    onEvent: async (event) => {
      if (event.kind === 'workflow.checkpointed' && event.checkpoint !== undefined && event.checkpoint.phase !== 'failed') {
        await writeJsonAtomic(path, event.checkpoint);
      }
    },
  });
  const input = { input: { runId } };
  const result = checkpoint === undefined
    ? await start()
    : await resume(checkpoint);
  if (result.status !== 'succeeded') {
    throw new Error(result.steps.at(-1)?.error ?? result.statusReason ?? `Crew workflow ${result.status}`);
  }
  if (!log.history.some((entry) => entry.agent === 'crew' && entry.event === 'run.finished')) {
    log.append({ agent: 'crew', phase: 'run', event: 'run.finished' });
  }
  return result;

  function start() {
    if (log.history.some(({ event }) => event === 'run.started')) recordResume('input (no workflow checkpoint)');
    else log.append({ agent: 'crew', phase: 'run', event: 'run.started' });
    return runner.run(workflow, input);
  }

  function resume(saved: AgentWorkflowCheckpoint) {
    const failed = saved.phase === 'failed' ? log.history.filter(({ event }) => event === 'phase.failed' || event === 'started').at(-1)?.phase : undefined;
    const phase = saved.nextNodeIds[0] ?? failed ?? 'complete';
    if (!log.history.some(({ event }) => event === 'run.started')) log.append({ agent: 'crew', phase: 'run', event: 'run.started' });
    recordResume(phase);
    return runner.resume(workflow, input, { checkpoint: saved });
  }

  function recordResume(phase: string) {
    log.append({ agent: 'crew', phase: 'run', event: 'run.resumed', detail: `from phase ${phase}` });
    log.append({ agent: 'crew', phase: 'run', event: 'resume.queue', detail: queue.counts() });
  }
}
