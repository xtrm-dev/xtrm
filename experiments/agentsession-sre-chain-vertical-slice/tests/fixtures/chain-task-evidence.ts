/**
 * Evidence dump for XTRM-1288.
 *
 * Section A runs the real scheduler once: it shows the chain-run task, the
 * child step task it created, the step's own conversation and the facts as
 * entries. Section B drives the same production call the scheduler uses for
 * each dispatch intent (`dispatchStepTask`) twice, to show one conversation per
 * dispatched step. Everything printed is API output — no log lines.
 */
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Tx } from "@earendil-works/pi-durable";

import { newResolvedChain } from "../../src/chain/topology.ts";
import { initialRunState } from "../../src/chain/reducer.ts";
import {
  commitChain,
  closeChainStorage,
  dispatchStepTask,
  ensureChainRunTask,
  loadRunTaskRefs,
  openChainStorage,
} from "../../src/chain/durable.ts";
import {
  initRunDir,
  listChainTasks,
  listStepConversations,
  loadChainDocument,
  loadChainTaskDocument,
  paths,
  readChainFacts,
  saveRunState,
} from "../../src/chain/store.ts";
import { projectChainDocument, runToCompletion } from "../../src/chain/scheduler.ts";

/** The step task ids, in the shape the scheduler's projection takes. */
function projectDocument(
  chain: ReturnType<typeof chainFor>,
  run: Parameters<typeof projectChainDocument>[1],
  stepTaskIds: Record<string, { task_id: string; conversation_id: string }>,
) {
  const ids: Record<string, { task_id: string; conversation_id: string }> = {};
  for (const [stepId, ref] of Object.entries(stepTaskIds)) {
    ids[stepId] = { task_id: ref.task_id, conversation_id: ref.conversation_id };
  }
  return projectChainDocument(chain, run, ids);
}

const stateDir = await fsp.mkdtemp(path.join(os.tmpdir(), "xtrm-1288-evidence-"));
const header = (t: string) => console.log(`\n### ${t}`);

function chainFor(chainId: string) {
  return newResolvedChain({
    chain_id: chainId,
    root_bead_id: "xtrm-1288-evidence",
    fingerprint: {
      pi_package: { name: "pi-coding-agent", version: "0.84.2" },
      beads_version: "1.2.2",
      experiment_source_dir: "experiments/agentsession-sre-chain-vertical-slice",
      experiment_source_dirty: false,
      baseline_specialists: [],
    },
  });
}

async function scanOwned(runTaskId: string) {
  const harness = await openChainStorage(stateDir);
  return harness.commit(
    (tx: Tx) => tx.scanConversations({ ownerTaskId: Number(runTaskId) as never }, 50),
    BACKGROUND_CONTEXT,
  );
}

// ---------------------------------------------------------------------------
// Section A — the scheduler creates the run task and one child task per dispatch
// ---------------------------------------------------------------------------
const runA = "run-scheduler";
const pA = paths(stateDir, runA);
await initRunDir(pA);
const chainA = chainFor("sre-team");
await saveRunState(pA, initialRunState(chainA, runA));
await runToCompletion(
  {
    paths: pA,
    chain: chainA,
    channelId: `chain:${chainA.chain_id}`,
    targetRepo: stateDir,
    onFact: () => {},
    maxIterations: 1,
  },
  "evidence brief",
);

const refsA = (await loadRunTaskRefs(stateDir, runA))!;
header("A. chain-run task created by runToCompletion()");
console.log(JSON.stringify(refsA, null, 2));

header("A. task records (run task + the child task it created)");
console.log(JSON.stringify(await listChainTasks(pA), null, 2));

header("A. Tx.scanConversations({ ownerTaskId: <chain-run task> })");
console.log(JSON.stringify(await scanOwned(refsA.run_task_id), null, 2));

header("A. chain document on the run task (live read)");
console.log(JSON.stringify(await loadChainTaskDocument(pA), null, 2));

header("A. facts as entries of the chain-run conversation");
console.log(
  JSON.stringify(
    (await readChainFacts(pA)).map((f) => ({
      kind: f.kind,
      step_id: f.step_id ?? null,
      detail: f.detail,
    })),
    null,
    2,
  ),
);

// ---------------------------------------------------------------------------
// Section B — one conversation per dispatched step (two steps, one batch)
// ---------------------------------------------------------------------------
const runB = "run-two-steps";
const pB = paths(stateDir, runB);
await initRunDir(pB);
const chainB = chainFor("sre-team-two");
const runStateB = initialRunState(chainB, runB);
runStateB.steps.explorer!.status = "dispatched";
runStateB.steps.observability!.status = "dispatched";
await saveRunState(pB, runStateB);
const refsB = await ensureChainRunTask(stateDir, runB, { chain_id: chainB.chain_id });

for (const stepId of ["explorer", "observability"]) {
  const step = runStateB.steps[stepId]!;
  await dispatchStepTask(stateDir, runB, {
    stepId,
    attempt: step.attempts,
    executionId: `exec-${stepId}-${step.attempts}`,
    fact: {
      ts: new Date().toISOString(),
      chain_id: chainB.chain_id,
      kind: "step.start",
      detail: `exec=exec-${stepId}-${step.attempts} attempt=${step.attempts}`,
      step_id: stepId,
    },
  });
}

header("B. one conversation per dispatched step, each owned by ITS step task");
// The ownership the contract asks for is the child's: `scanConversations` with
// the step task as owner returns exactly the conversation that step works in.
const ownedB = await listStepConversations(pB);
console.log(JSON.stringify(ownedB, null, 2));
console.log(
  JSON.stringify({
    dispatched_steps: ["explorer", "observability"],
    conversations: ownedB.length,
    distinct: new Set(ownedB.map((c) => c.conversation_id)).size,
    owned_by_step_tasks: ownedB.every((c) => c.owner_task_id === c.task_id),
    none_is_the_run_task: ownedB.every((c) => c.conversation_id !== refsB.run_conversation_id),
  }),
);

header("B. task graph: each step task owned by the run task");
const harness = await openChainStorage(stateDir);
const graph = await harness.watchTaskGraph(BACKGROUND_CONTEXT);
console.log(
  JSON.stringify(
    Object.values(graph.value.tasks).map((n: any) => ({
      id: String(n.id),
      kind: n.kind,
      owner: n.owner === undefined ? null : String(n.owner),
      conversation: String(n.conversationId),
      state: n.state.status,
    })),
    null,
    2,
  ),
);

header("B. store surface (listStepConversations / listChainTasks)");
console.log(JSON.stringify(await listStepConversations(pB), null, 2));
console.log(JSON.stringify(await listChainTasks(pB), null, 2));

// Commit the document the run state implies (the scheduler does this on every
// advance), with a non-trivial attempt and remediation count so the restart
// check compares values that could plausibly drift.
runStateB.steps.explorer!.attempts = 2;
runStateB.steps.explorer!.remediation_loops = 1;
runStateB.status = "running";
runStateB.steps["observability"]!.status = "satisfied";
runStateB.reviewer_verdict = "PASS";
await saveRunState(pB, runStateB);
await commitChain(stateDir, runB, {
  document: projectDocument(chainB, runStateB, (await loadRunTaskRefs(stateDir, runB))!.step_tasks),
  runState: runStateB,
});
void refsB;

// ---------------------------------------------------------------------------
// Section C — the document reads back identically after a restart
// ---------------------------------------------------------------------------
header("C. document before restart");
const before = await loadChainDocument(pB);
console.log(JSON.stringify(before?.document, null, 2));
await closeChainStorage(stateDir);
header("C. document after close + reopen (same process, new harness)");
const after = await loadChainDocument(pB);
console.log(
  JSON.stringify(
    {
      live: after?.live,
      identical: JSON.stringify(after?.document) === JSON.stringify(before?.document),
      document: after?.document,
    },
    null,
    2,
  ),
);

// Also settle the run and prove the record copy answers a post-close read.
await commitChain(stateDir, runB, {
  facts: [
    {
      ts: new Date().toISOString(),
      chain_id: chainB.chain_id,
      kind: "chain.close",
      detail: "terminal: closed_pass",
    },
  ],
  document: { ...before!.document, status: "closed_pass", close_reason: "verdict PASS" },
  settleRun: { status: "closed_pass" },
});
await closeChainStorage(stateDir);
// A restarted host reopens, reconciles and the ended run task retires its own
// document; the record copy is what the read returns from then on.
const reopened = await openChainStorage(stateDir);
await Promise.race([
  reopened.waitForTask(Number(refsB.run_task_id) as never, BACKGROUND_CONTEXT),
  new Promise((r) => setTimeout(r, 2000)),
]);
await closeChainStorage(stateDir);
header("C. after the run task ends: task document retired, record copy still readable");
const closed = await loadChainDocument(pB);
console.log(JSON.stringify({ live: closed?.live, document: closed?.document }, null, 2));
console.log(JSON.stringify(await listChainTasks(pB), null, 2));

await closeChainStorage(stateDir);
await fsp.rm(stateDir, { recursive: true, force: true });
