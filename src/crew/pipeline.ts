import {
  AgentWorkflowRunner, OmegaRuntime, ToolRegistry, defineWorkflow, inputStep, outputStep, tool, toolStep,
  type AgentWorkflowCheckpoint, type JsonValue,
} from '@future-agi/omega-core';
import type { Config } from '../config.js';
import { readJson, writeJsonAtomic } from '../state/atomic.js';
import { openJobQueue, type JobQueue, type JobQueueOptions } from '../state/job-queue.js';
import { RunLog, type LogAgent } from '../state/run-log.js';
import { runPath } from '../state/run-path.js';
import { matrixPhase } from './matrix.js';
import { scoutPhase } from './scout.js';

const phases = ['scout', 'matrix', 'judge', 'bisect', 'fix', 'verify', 'report'] as const;
export type Phase = typeof phases[number];

const agents: Record<Phase, LogAgent> = {
  scout: 'scout', matrix: 'runner', judge: 'judge', bisect: 'bisector', fix: 'fixer',
  verify: 'gatekeeper', report: 'herald',
};

interface PhaseContext {
  config: Config;
  runId: string;
  log: RunLog;
  queue: JobQueue;
  outputs: Readonly<Partial<Record<Phase, JsonValue>>>;
}

export type PhaseHandlers = Record<Phase, (context: PhaseContext) => Promise<JsonValue>>;

type CrewOptions = Pick<PhaseContext, 'config' | 'runId'> & {
  handlers: Pick<PhaseHandlers, 'judge' | 'bisect' | 'fix' | 'verify' | 'report'> & Partial<Pick<PhaseHandlers, 'scout' | 'matrix'>>;
  queueOptions?: Omit<JobQueueOptions, 'reclaimInterrupted'>;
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
        const result = await handlers[phase]({ ...context, outputs });
        await writeJsonAtomic(path, result);
        log.append({ agent, phase, event: 'finished' });
        return result;
      },
    }));
  }
  return tools;
}

export async function runCrew({ config, runId, handlers, queueOptions }: CrewOptions) {
  const path = runPath(config.paths.stateDir, runId, 'checkpoint.json');
  const checkpoint = await readJson<AgentWorkflowCheckpoint>(path);
  const log = new RunLog(config.paths.runsDir, runId);
  const { testTimeoutSeconds, flakeReruns } = config.runner;
  const queue = await openJobQueue(config.paths, runId, {
    leaseVisibilityMs: testTimeoutSeconds * (2 + flakeReruns) * 1_000 + 30_000,
    ...queueOptions,
    reclaimInterrupted: true,
  });
  const tools = registerTools({ config, runId, log, queue }, { scout: scoutPhase, matrix: matrixPhase(), ...handlers });
  const runner = new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ tools }),
    onEvent: async (event) => {
      if (event.kind === 'workflow.checkpointed' && event.checkpoint !== undefined) {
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
    log.append({ agent: 'crew', phase: 'run', event: 'run.started' });
    return runner.run(workflow, input);
  }

  function resume(saved: AgentWorkflowCheckpoint) {
    const phase = saved.nextNodeIds[0] ?? 'complete';
    log.append({ agent: 'crew', phase: 'run', event: 'run.resumed', detail: `from phase ${phase}` });
    return runner.resume(workflow, input, { checkpoint: saved });
  }
}
