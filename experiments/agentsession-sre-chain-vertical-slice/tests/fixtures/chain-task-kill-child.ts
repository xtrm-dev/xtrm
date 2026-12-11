/**
 * Child process for tests/chain-task-model.test.ts (XTRM-1288).
 *
 * It drives the real adapter through one scheduler-shaped advance — create the
 * chain-run task, dispatch a step as a child task, commit a chain document and
 * a settling fact — prints the committed document as one READY line, and then
 * waits to be SIGKILLed. The parent asserts that what it printed is exactly
 * what a fresh process reads from storage.
 */

import {
  closeChainStorage,
  commitChain,
  dispatchStepTask,
  ensureChainRunTask,
  loadChainDocument,
} from "../../src/chain/durable.ts";
import { initRunDir, loadRunState, paths, saveRunState } from "../../src/chain/store.ts";
import { initialRunState } from "../../src/chain/reducer.ts";
import { newResolvedChain } from "../../src/chain/topology.ts";
import type { ChainDocument } from "../../src/chain/types.ts";

const [stateDir, runId] = process.argv.slice(2);
if (!stateDir || !runId) {
  process.stderr.write("usage: chain-task-kill-child.ts <stateDir> <runId>\n");
  process.exit(2);
}

const chain = newResolvedChain({
  chain_id: "chain-task-model",
  root_bead_id: "xtrm-task-model",
  fingerprint: {
    pi_package: { name: "pi-coding-agent", version: "0.84.2" },
    beads_version: "1.2.2",
    experiment_source_dir: "experiments/agentsession-sre-chain-vertical-slice",
    experiment_source_dirty: false,
    baseline_specialists: [],
  },
});

const p = paths(stateDir, runId);
await initRunDir(p);

const run = initialRunState(chain, runId);
run.steps.explorer!.status = "dispatched";
run.steps.explorer!.attempts = 2;
run.steps.explorer!.remediation_loops = 1;
run.steps["observability"]!.status = "satisfied";
await saveRunState(p, run);

await ensureChainRunTask(stateDir, runId, { chain_id: chain.chain_id });
await dispatchStepTask(stateDir, runId, {
  stepId: "explorer",
  attempt: 2,
  executionId: "exec-explorer-2",
  fact: {
    ts: new Date().toISOString(),
    chain_id: chain.chain_id,
    kind: "step.start",
    detail: "explorer dispatched",
    step_id: "explorer",
  },
});

const document: ChainDocument = {
  status: "running",
  entry_step: chain.entry_step_id,
  steps: {
    explorer: {
      status: "produced_result",
      attempts: 2,
      remediation_loops: 1,
      last_execution_id: "exec-explorer-2",
      task_id: null,
      conversation_id: null,
      last_entry_id: null,
    },
    "observability": {
      status: "satisfied",
      attempts: 1,
      remediation_loops: 0,
      last_execution_id: "exec-obs-1",
      task_id: null,
      conversation_id: null,
      last_entry_id: null,
    },
  },
  reviewer_verdict: "PASS",
  close_reason: null,
};

run.steps.explorer!.status = "produced_result";
run.steps.explorer!.last_execution_id = "exec-explorer-2";
await saveRunState(p, run);

const reads = await commitChain(stateDir, runId, {
  facts: [
    {
      ts: new Date().toISOString(),
      chain_id: chain.chain_id,
      kind: "step.done",
      detail: "agent_end ok",
      step_id: "explorer",
    },
  ],
  settleSteps: [{ stepId: "explorer", attempt: 2, status: "produced_result", error: null }],
  document,
  runState: run,
  chainProgress: {
    chain_run_id: runId,
    status: run.status,
    reviewer_verdict: run.reviewer_verdict,
    last_reduce_at: run.last_reduce_at,
    steps: {},
  },
  mirrors: { runState: p.runState, chainProgress: p.chainProgress },
});
void reads;

// Read back what was committed, so the parent compares two real reads.
const committed = await loadChainDocument(stateDir, runId);
const persisted = (await loadRunState(p))!;
if (!committed) {
  process.stderr.write("child: chain document missing after commit\n");
  process.exit(1);
}

process.stdout.write(
  `READY ${JSON.stringify({
    documentStatus: committed.document.status,
    stepStatus: committed.document.steps.explorer?.status ?? null,
    attempts: committed.document.steps.explorer?.attempts ?? null,
    remediationLoops: committed.document.steps.explorer?.remediation_loops ?? null,
    steps: committed.document.steps,
    persistedStatus: persisted.status,
  })}\n`,
);

// Hold the storage open until the parent kills this process.
await new Promise(() => {});
void closeChainStorage;
