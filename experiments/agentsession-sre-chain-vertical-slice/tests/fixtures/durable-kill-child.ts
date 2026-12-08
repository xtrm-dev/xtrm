/**
 * Child process for the kill-and-resume test (tests/durable-resume.test.ts).
 *
 * It does real work through the production call sites — write a run record
 * through `store.ts`, publish evidence, move a step into `dispatched` — and
 * then waits to be SIGKILLed by its parent. Nothing in it is a stub except the
 * agent dispatch itself, which never runs because the kill happens first.
 *
 * argv: <stateDir> <runId> <ready|die>
 */

import * as path from "node:path";
import { newResolvedChain } from "../../src/chain/topology.ts";
import { initialRunState } from "../../src/chain/reducer.ts";
import { appendEvidenceIndex, appendIntent, initRunDir, paths, saveResolvedChain, saveRunState } from "../../src/chain/store.ts";
import { executionId, participantId } from "../../src/util/ids.ts";
import { openChainStorage } from "../../src/chain/durable.ts";

const [stateDir, runId] = process.argv.slice(2) as [string, string];

const chain = newResolvedChain({
  chain_id: "chain-sre-kill",
  root_bead_id: "xtrm-kill",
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

// Make sure the storage exists and is ours before the parent's clock starts.
await openChainStorage(stateDir);

await saveResolvedChain(p, chain);

const run = initialRunState(chain, runId);
run.steps["coordinator-entry"]!.status = "satisfied";
run.steps["coordinator-entry"]!.last_satisfied_at = new Date().toISOString();
run.steps["coordinator-entry"]!.last_execution_id = "exec-chain-sre-kill-chain-coordinator-1";
// Explorer produced its evidence and is about to settle: this is a committed
// step.done that a resumed run must not lose.
run.steps.explorer!.status = "produced_result";
run.steps.explorer!.last_execution_id = "exec-chain-sre-kill-explorer-1";

await appendEvidenceIndex(p, {
  schema_version: "evidence.v1",
  evidence_id: "ev-topo-0001",
  chain_id: chain.chain_id,
  step_id: "explorer",
  kind: "topology.map",
  producer_role: "explorer",
  producer_participant_id: "chain-sre-kill::explorer",
  created_at: new Date().toISOString(),
  summary: "topology mapped",
  body_ref: "ev-topo-0001.json",
} as any);

// Persist that, then move explorer into `dispatched` the way the scheduler
// does for the NEXT step: the interrupted attempt is now a storage fact.
await saveRunState(p, run);

const dispatched = structuredClone(run);
const target = dispatched.steps["observability"] ?? Object.values(dispatched.steps)[0]!;
target.status = "dispatched";
target.attempts = 1;
target.last_execution_id = "exec-chain-sre-kill-observability-1";
dispatched.processed_intent_keys = [
  `chain-sre-kill/step:${target.step_id}/attempt:1/dispatch`,
];
dispatched.status = "running";
// Exactly the scheduler's order (src/chain/scheduler.ts:424-433): keys and the
// dispatched status commit BEFORE the intent is appended, so a resumed run can
// tell an intent that was already acted on from one that was not.
await saveRunState(p, dispatched);
await appendIntent(p, {
  kind: "dispatch",
  participant_id: participantId(chain.chain_id, target.step_id as any),
  step_id: target.step_id,
  attempt: 1,
  idempotency_key: `chain-sre-kill/step:${target.step_id}/attempt:1/dispatch`,
  reason: "ready",
});
void executionId;

process.stdout.write(`READY ${target.step_id} ${path.join(stateDir, runId)}\n`);

// Wait to be killed. The test asserts the kill landed, so never exit normally.
setInterval(() => {}, 1000);
