/**
 * XTRM-1288 / ADR-010 §2: one chain-run task owns the run; one child task per
 * dispatched step owns exactly one conversation; the chain document lives on
 * the run task and reads back identically after a restart; facts are entries
 * in the run conversation, not a parallel log.
 *
 * The evidence asserted here is API output — `scanConversations`, task
 * records, conversation entries — never a line in a log file.
 */

import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import {
  closeChainStorage,
  commitChain,
  dispatchStepTask,
  ensureChainRunTask,
  listChainTasks,
  listStepConversations,
  loadChainDocument,
  loadRunTaskRefs,
  openChainStorage,
  readChainFacts,
} from "../src/chain/durable.ts";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  ensureChainRunTask as ensureRunTaskViaStore,
  initRunDir,
  listChainTasks as listTasksViaStore,
  listStepConversations as listConversationsViaStore,
  loadChainDocument as loadDocumentViaStore,
  loadRunState,
  paths,
  readChainFacts as readFactsViaStore,
  saveRunState,
  loadMirrorError,
  readInflight,
  readRecordSeq,
} from "../src/chain/store.ts";
import { initialRunState } from "../src/chain/reducer.ts";
import { projectChainDocument } from "../src/chain/scheduler.ts";
import { newResolvedChain } from "../src/chain/topology.ts";
import type {
  ChainDocument,
  ChainStatus,
  RunState,
  RuntimeFact,
  SchedulerIntent,
  StepExecutionState,
} from "../src/chain/types.ts";

const CHILD = path.join(import.meta.dir, "fixtures", "chain-task-kill-child.ts");

let stateDir: string;

beforeAll(async () => {
  stateDir = await fsp.mkdtemp(path.join(os.tmpdir(), "xtrm-task-model-"));
});
afterAll(async () => {
  await closeChainStorage(stateDir);
  await fsp.rm(stateDir, { recursive: true, force: true });
});

function makeChain(chainId: string) {
  return newResolvedChain({
    chain_id: chainId,
    root_bead_id: "xtrm-task-model",
    fingerprint: {
      pi_package: { name: "pi-coding-agent", version: "0.84.2" },
      beads_version: "1.2.2",
      experiment_source_dir: "experiments/agentsession-sre-chain-vertical-slice",
      experiment_source_dirty: false,
      baseline_specialists: [],
    },
  });
}

function fact(kind: RuntimeFact["kind"], detail: string, stepId?: string): RuntimeFact {
  return {
    ts: new Date().toISOString(),
    chain_id: "chain-task-model",
    kind,
    detail,
    ...(stepId ? { step_id: stepId } : {}),
  };
}

/** Two steps dispatched, as the reducer would report them. */
function dispatchedRun(runId: string): RunState {
  const chain = makeChain("chain-task-model");
  const run = initialRunState(chain, runId);
  run.steps.explorer!.status = "dispatched";
  run.steps["observability"]!.status = "dispatched";
  return run;
}

describe("chain run task model (ADR-010 §2)", () => {
  test("one run task; one child task per dispatched step, each owning one conversation", async () => {
    const runId = "run-ownership";
    const p = paths(stateDir, runId);
    await initRunDir(p);
    const chain = makeChain("chain-task-model");
    await saveRunState(p, initialRunState(chain, runId));

    // One chain-run task, adopted (not recreated) on a second call.
    const first = await ensureChainRunTask(stateDir, runId, { chain_id: chain.chain_id });
    const again = await ensureChainRunTask(stateDir, runId, { chain_id: chain.chain_id });
    expect(first.created).toBe(true);
    expect(again.created).toBe(false);
    expect(again.run_task_id).toBe(first.run_task_id);

    const run = dispatchedRun(runId);
    for (const stepId of ["explorer", "observability"]) {
      const step = run.steps[stepId]!;
      await dispatchStepTask(stateDir, runId, {
        stepId,
        attempt: step.attempts,
        executionId: `${chain.chain_id}::${stepId}::${step.attempts}`,
        // Production always dispatches with the projection it is about to
        // store (scheduler.dispatchStepTask); passing it here keeps the test on
        // the same path instead of a weaker one.
        document: projectChainDocument(chain, run),
        fact: fact("step.start", `exec attempt ${step.attempts}`, stepId),
      });
    }

    // Ownership comes from the conversation records, not from a log line.
    const conversations = await listStepConversations(stateDir, runId);
    expect(conversations).toHaveLength(2);
    // Each conversation is owned by ITS STEP TASK, not by the run task. The
    // weaker assertion (owner is the run task) passes for the defect this test
    // exists to catch: children that never own their conversations.
    const refsNow = await loadRunTaskRefs(stateDir, runId);
    for (const owned of conversations) {
      const stepTaskId = refsNow?.step_tasks[owned.step_id]?.task_id;
      expect(stepTaskId).toBeTruthy();
      expect(owned.owner_task_id).toBe(stepTaskId!);
      expect(owned.owner_task_id).not.toBe(first.run_task_id);
      // The document names the conversation its step task owns.
      const doc = await loadChainDocument(stateDir, runId);
      expect(doc?.document.steps[owned.step_id]?.conversation_id).toBe(owned.conversation_id);
      expect(doc?.document.steps[owned.step_id]?.task_id).toBe(stepTaskId!);
    }
    // Each step owns a DISTINCT conversation, and none is the run conversation.
    expect(new Set(conversations.map((c) => c.conversation_id)).size).toBe(2);
    expect(conversations.map((c) => c.conversation_id)).not.toContain(first.run_conversation_id);

    // The task graph shows each step task owned by the run task.
    const tasks = await listChainTasks(stateDir, runId);
    const runTask = tasks.find((t) => t.task_id === first.run_task_id);
    expect(runTask?.kind).toBe("xtrm.chain_run");
    expect(runTask?.owner_task_id).toBeNull();
    const stepTasks = tasks.filter((t) => t.kind === "xtrm.chain_step");
    expect(stepTasks).toHaveLength(2);
    for (const stepTask of stepTasks) {
      expect(stepTask.owner_task_id).toBe(first.run_task_id);
    }

    // The store surface forwards to the same substrate values.
    const viaStore = await listConversationsViaStore(p);
    expect(viaStore.map((c) => c.conversation_id).sort()).toEqual(
      conversations.map((c) => c.conversation_id).sort(),
    );
    expect((await listTasksViaStore(p)).length).toBe(tasks.length);
  });

  test("a step dispatched twice for one attempt creates no second conversation", async () => {
    const runId = "run-idempotent";
    const p = paths(stateDir, runId);
    await initRunDir(p);
    const chain = makeChain("chain-task-model");
    await saveRunState(p, initialRunState(chain, runId));
    await ensureChainRunTask(stateDir, runId, { chain_id: chain.chain_id });

    const args = { stepId: "explorer", attempt: 1, executionId: "exec-1" };
    const a = await dispatchStepTask(stateDir, runId, args);
    const b = await dispatchStepTask(stateDir, runId, args);
    expect(b.created).toBe(false);
    expect(b.task_id).toBe(a.task_id);
    expect(b.conversation_id).toBe(a.conversation_id);

    const conversations = await listStepConversations(stateDir, runId);
    expect(conversations).toHaveLength(1);
  });

  test("facts are entries of the chain-run conversation, listable with no log read", async () => {
    const runId = "run-facts";
    const p = paths(stateDir, runId);
    await initRunDir(p);
    const chain = makeChain("chain-task-model");
    await saveRunState(p, initialRunState(chain, runId));
    await ensureChainRunTask(stateDir, runId, { chain_id: chain.chain_id });

    const facts = [
      fact("chain.ready", "chain created"),
      fact("step.ready", "explorer ready", "explorer"),
      fact("step.start", "explorer dispatched", "explorer"),
    ];
    const ids = await commitChain(stateDir, runId, { facts });
    expect(ids).toHaveLength(3);

    const read = await readChainFacts(stateDir, runId);
    expect(read.map((f) => f.kind)).toEqual(["chain.ready", "step.ready", "step.start"]);
    expect(read.map((f) => f.detail)).toEqual(facts.map((f) => f.detail));
    // Same facts through the store surface.
    expect((await readFactsViaStore(p)).length).toBe(3);

    // No activity log exists for the run: per-step activity is Pi's own entries and the
    // chain facts above are entries in the run conversation.
    expect(fs.existsSync(path.join(p.root, "forensics"))).toBe(false);
  });

  test("the chain document is on the run task and survives a host restart identically", async () => {
    const runId = "run-restart";
    const p = paths(stateDir, runId);
    await initRunDir(p);
    const chain = makeChain("chain-task-model");
    const run = dispatchedRun(runId);
    run.steps.explorer!.attempts = 2;
    run.steps.explorer!.remediation_loops = 1;
    run.steps["observability"]!.status = "satisfied";
    run.reviewer_verdict = "PASS";
    await saveRunState(p, run);
    const refs = await ensureChainRunTask(stateDir, runId, { chain_id: chain.chain_id });
    await dispatchStepTask(stateDir, runId, {
      stepId: "explorer",
      attempt: 1,
      executionId: "exec-1",
      fact: fact("step.start", "explorer dispatched", "explorer"),
    });

    const document: ChainDocument = {
      status: "running",
      entry_step: chain.entry_step_id,
      steps: {
        explorer: {
          status: "dispatched",
          attempts: 2,
          remediation_loops: 1,
          last_execution_id: "exec-1",
          task_id: null,
          conversation_id: null,
          last_entry_id: null,
        },
        "observability": {
          status: "satisfied",
          attempts: 1,
          remediation_loops: 0,
          last_execution_id: "exec-0",
          task_id: null,
          conversation_id: null,
          last_entry_id: null,
        },
      },
      reviewer_verdict: "PASS",
      close_reason: null,
    };
    await commitChain(stateDir, runId, { document, runState: run });

    const before = await loadChainDocument(stateDir, runId);
    expect(before?.live).toBe(true);
    expect(before?.run_task_id).toBe(refs.run_task_id);
    expect(before?.document).toEqual(document);

    // A restart is a new host process over the same storage: close and reopen.
    await closeChainStorage(stateDir);

    const after = await loadChainDocument(stateDir, runId);
    expect(after?.document).toEqual(document);
    expect(after?.document.status).toBe("running");
    expect(after?.document.steps.explorer?.attempts).toBe(2);
    expect(after?.document.steps.explorer?.remediation_loops).toBe(1);
    expect(after?.document.reviewer_verdict).toBe("PASS");

    // The store surface reads the same document.
    const viaStore = await loadDocumentViaStore(p);
    expect(viaStore?.document).toEqual(document);

    // Facts written before the restart are still entries of the run conversation.
    expect((await readChainFacts(stateDir, runId)).length).toBe(1);
  });

  test("closing the run settles the run task, retires its document and keeps the record copy", async () => {
    const runId = "run-close";
    const p = paths(stateDir, runId);
    await initRunDir(p);
    const chain = makeChain("chain-task-model");
    const run = dispatchedRun(runId);
    run.status = "closed_pass";
    run.reviewer_verdict = "PASS";
    run.close_reason = "verdict PASS";
    await saveRunState(p, run);
    const refs = await ensureChainRunTask(stateDir, runId, { chain_id: chain.chain_id });

    const closedDocument: ChainDocument = {
      status: "closed_pass",
      entry_step: chain.entry_step_id,
      steps: {},
      reviewer_verdict: "PASS",
      close_reason: "verdict PASS",
    };
    await commitChain(stateDir, runId, {
      facts: [fact("chain.close", "terminal: closed_pass")],
      document: closedDocument,
      runState: run,
      settleRun: { status: run.status },
    });

    // The task ends, so its own document is retired...
    await closeChainStorage(stateDir);
    const harness = await openChainStorage(stateDir);
    harness.resume();
    const settledRun = await harness.waitForTask(Number(refs.run_task_id) as any, BACKGROUND_CONTEXT);
    expect((settledRun.state.outcome as { status: string }).status).toBe("completed");
    const after = await loadChainDocument(stateDir, runId);
    expect(after?.live).toBe(false);
    expect(after?.document.status).toBe("closed_pass");
    expect(after?.document.reviewer_verdict).toBe("PASS");
    expect(after?.document.close_reason).toBe("verdict PASS");

    // ...and the settled task is still a recorded part of the tree.
    const tasks = await listChainTasks(stateDir, runId);
    const runTask = tasks.find((t) => t.task_id === refs.run_task_id);
    expect(runTask?.outcome).toBe("completed");

    // The close fact is an entry of the run conversation, readable with no log.
    const facts = await readChainFacts(stateDir, runId);
    expect(facts.at(-1)?.kind).toBe("chain.close");
  });

  test("a step conversation is never shared between steps after a restart", async () => {
    const runId = "run-shared";
    await initRunDir(paths(stateDir, runId));
    const chain = makeChain("chain-task-model");
    await ensureChainRunTask(stateDir, runId, { chain_id: chain.chain_id });
    const first = await dispatchStepTask(stateDir, runId, { stepId: "explorer", attempt: 1, executionId: "e1" });
    await closeChainStorage(stateDir);
    const second = await dispatchStepTask(stateDir, runId, {
      stepId: "reviewer",
      attempt: 1,
      executionId: "e2",
    });
    expect(second.conversation_id).not.toBe(first.conversation_id);
    const conversations = await listStepConversations(stateDir, runId);
    expect(new Set(conversations.map((c) => c.conversation_id)).size).toBe(conversations.length);
    // And each is owned by its own step task: two steps sharing one
    // conversation would leave both tasks without a conversation of their own.
    expect(new Set(conversations.map((c) => c.owner_task_id)).size).toBe(conversations.length);
    for (const owned of conversations) {
      const stepTaskId = (await loadRunTaskRefs(stateDir, runId))?.step_tasks[owned.step_id]?.task_id;
      expect(owned.owner_task_id).toBe(stepTaskId!);
    }
  });

  test("kill -9 after a step settles: the chain document reads back identically in a new process", async () => {
    const runId = "run-kill";
    const runDir = path.join(stateDir, runId);
    const before = await killChildAfterReady(runId);
    // The child wrote the document, settled the step and was killed. A fresh
    // process reads the committed document from storage.
    expect(before.documentStatus).toBe("running");

    await closeChainStorage(stateDir);
    const after = await loadChainDocument(stateDir, runId);
    expect(after?.document.status).toBe(before.documentStatus);
    expect(after?.document.steps.explorer?.status).toBe(before.stepStatus!);
    expect(after?.document.steps.explorer?.attempts).toBe(before.attempts);
    expect(after?.document.steps.explorer?.remediation_loops).toBe(before.remediationLoops);
    // The pre-kill values are the same values, not merely plausible ones.
    expect(JSON.stringify(after?.document.steps)).toBe(JSON.stringify(before.steps));

    // The step task belongs to the run task and ends with the outcome the
    // document records. If the host died between committing the settlement and
    // the task consuming it, the next advance reconciles the two.
    const tasks = await listChainTasks(stateDir, runId);
    const stepTask = tasks.find((t) => t.kind === "xtrm.chain_step");
    expect(stepTask?.owner_task_id).toBe((await loadRunTaskRefs(stateDir, runId))!.run_task_id);
    if (stepTask?.state === "terminal") {
      expect(stepTask.outcome).toBe("completed");
    } else {
      await commitChain(stateDir, runId, { facts: [] });
      const harness = await openChainStorage(stateDir);
      const settled = await harness.waitForTask(Number(stepTask!.task_id) as any, BACKGROUND_CONTEXT);
      const outcome = settled.state.outcome as { status: string; result?: { status: string } };
      expect(outcome.status).toBe("completed");
      expect(outcome.result?.status).toBe("produced_result");
    }
    expect(fs.existsSync(runDir)).toBe(true);

    // Facts from before the kill are entries of the run conversation alone.
    const facts = await readChainFacts(stateDir, runId);
    expect(facts.some((f) => f.kind === "step.done")).toBe(true);
  });
});

interface ChildOutcome {
  documentStatus: ChainStatus;
  stepStatus: StepExecutionState["status"];
  attempts: number;
  remediationLoops: number;
  steps: unknown;
}

/**
 * Run the kill fixture, wait for its READY line (it printed the document it
 * committed), then SIGKILL it. A SIGKILL is the only proof that the document
 * survived because it was committed rather than because it was in memory.
 */
async function killChildAfterReady(runId: string): Promise<ChildOutcome> {
  // The child process owns the storage while it runs: release this process's
  // handle first, or two writers would hold one SQLite file.
  await closeChainStorage(stateDir);
  const child = spawn(process.execPath, ["run", CHILD, stateDir, runId], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const ready = new Promise<ChildOutcome>((resolve, reject) => {
    let out = "";
    let err = "";
    child.stdout.on("data", (b) => {
      out += String(b);
      const line = out.split("\n").find((l) => l.startsWith("READY "));
      if (!line) return;
      try {
        resolve(JSON.parse(line.slice("READY ".length)) as ChildOutcome);
      } catch (e) {
        reject(e);
      }
    });
    child.stderr.on("data", (b) => {
      err += String(b);
    });
    child.on("exit", (code) => {
      if (!out.includes("READY ")) reject(new Error(`child exited ${code} before READY: ${err}`));
    });
  });
  try {
    return await ready;
  } finally {
    child.kill("SIGKILL");
    await new Promise((r) => child.on("exit", r));
  }
}

describe("scheduler wiring (XTRM-1288)", () => {
  test("runToCompletion creates the run task before any step work and keeps one tree", async () => {
    const runId = "run-scheduler";
    const p = paths(stateDir, runId);
    await initRunDir(p);
    const chain = makeChain("scheduler-chain");
    const run = initialRunState(chain, runId);
    run.steps["coordinator-entry"]!.status = "satisfied";
    await saveRunState(p, run);

    const facts: RuntimeFact[] = [];
    // maxIterations 2: the reducer may close or block immediately; either way
    // the run task must exist afterwards, and its facts must be entries.
    const { runToCompletion } = await import("../src/chain/scheduler.ts");
    await runToCompletion(
      {
        paths: p,
        chain,
        channelId: `chain:${chain.chain_id}`,
        targetRepo: stateDir,
        onFact: (f) => facts.push(f),
        maxIterations: 2,
      },
      "test incident brief",
    );

    const refs = await loadRunTaskRefs(stateDir, runId);
    expect(refs).not.toBeNull();
    expect(refs!.run_task_id).toBeTruthy();
    expect(refs!.run_conversation_id).toBeTruthy();

    // The document exists on the run task and carries the entry step.
    const doc = await loadChainDocument(stateDir, runId);
    expect(doc).not.toBeNull();
    expect(doc!.document.entry_step).toBe(chain.entry_step_id);
    expect(Object.keys(doc!.document.steps).length).toBeGreaterThan(0);
  }, 60_000);
});

describe("mirrors stay in step with the record (XTRM-1288)", () => {
  test("a scheduler advance rewrites chain/run-state.json and the progress mirror", async () => {
    const runId = "run-mirrors";
    const p = paths(stateDir, runId);
    await initRunDir(p);
    const chain = makeChain("mirror-chain");
    // A pre-refactor mirror must not survive an advance: seed a stale one.
    await fsp.mkdir(path.dirname(p.runState), { recursive: true });
    await fsp.writeFile(p.runState, JSON.stringify({ status: "initialized", steps: {} }) + "\n");

    const run = initialRunState(chain, runId);
    await saveRunState(p, run);
    const { runToCompletion } = await import("../src/chain/scheduler.ts");
    await runToCompletion(
      {
        paths: p,
        chain,
        channelId: `chain:${chain.chain_id}`,
        targetRepo: stateDir,
        onFact: () => {},
        maxIterations: 2,
      },
      "mirror brief",
    );

    const record = (await loadRunState(p))!;
    const runStateMirror = JSON.parse(await fsp.readFile(p.runState, "utf8"));
    expect(runStateMirror.status).toBe(record.status);
    expect(Object.keys(runStateMirror.steps).sort()).toEqual(Object.keys(record.steps).sort());

    const progressMirror = JSON.parse(await fsp.readFile(p.chainProgress, "utf8"));
    expect(progressMirror.chain_run_id).toBe(runId);
    expect(progressMirror.status).toBe(record.status);
  }, 60_000);
});

describe("a mirror failure never fails the advance (XTRM-1288)", () => {
  test("a mirror that cannot be written is recorded, not thrown", async () => {
    const runId = "run-mirror-failure";
    const p = paths(stateDir, runId);
    await initRunDir(p);
    const chain = makeChain("mirror-failure-chain");
    await saveRunState(p, initialRunState(chain, runId));

    // Make one mirror unwritable in a way the writer cannot route around: the
    // target path is a directory, so the rename after the temp write fails.
    await fsp.rm(p.runState, { force: true });
    await fsp.mkdir(p.runState, { recursive: true });

    const { runToCompletion } = await import("../src/chain/scheduler.ts");
    // Must resolve, not reject: the commit landed, so the advance succeeded and
    // the mirror failure is derived-state noise, recorded rather than thrown.
    await runToCompletion(
      {
        paths: p,
        chain,
        channelId: `chain:${chain.chain_id}`,
        targetRepo: stateDir,
        onFact: () => {},
        maxIterations: 1,
      },
      "mirror failure brief",
    );

    // The record carries the failure, so a later reader knows which mirror is stale.
    const recorded = await loadMirrorError(p);
    expect(recorded).toBeTruthy();
    expect(recorded).toContain(p.runState);
  }, 60_000);
});

describe("crash-resume records the attempt that was in flight (XTRM-1288)", () => {
  test("commitChain writes an inflight attempt for a step that enters dispatched", async () => {
    const runId = "run-inflight";
    const p = paths(stateDir, runId);
    await initRunDir(p);
    const chain = makeChain("inflight-chain");
    const run = initialRunState(chain, runId);
    await saveRunState(p, run);

    const stepId = "explorer";
    const dispatched: RunState = {
      ...run,
      steps: {
        ...run.steps,
        [stepId]: { ...run.steps[stepId]!, status: "dispatched", attempts: 1, last_execution_id: "exec-1" },
      },
    };
    await commitChain(p.stateDir, runId, { runState: dispatched });

    // The attempt must be recorded in the same commit that dispatches it: the
    // value read here is what a restarted host uses to settle the step.
    const doc = (await readInflight(p)) as Record<string, Record<string, unknown>> | null;
    expect(doc?.[stepId]).toBeTruthy();
    expect(doc?.[stepId]?.attempt).toBe(1);
    expect(doc?.[stepId]?.execution_id).toBe("exec-1");
  }, 60_000);
});

describe("dispatch is atomic with the record it advances (XTRM-1288)", () => {
  test("one commit per dispatched step: the task, its entry, the status and the key", async () => {
    const runId = "run-atomic";
    const p = paths(stateDir, runId);
    await initRunDir(p);
    const chain = makeChain("atomic-chain");
    const run = initialRunState(chain, runId);
    await saveRunState(p, run);
    await ensureChainRunTask(stateDir, runId, { chain_id: chain.chain_id });
    const before = await readRecordSeq(p);

    const steps = ["explorer", "observability"];
    let current = run;
    for (const stepId of steps) {
      const state: RunState = {
        ...current,
        processed_intent_keys: [...current.processed_intent_keys, `dispatch:${stepId}:1`],
        steps: { ...current.steps, [stepId]: { ...current.steps[stepId]!, status: "dispatched" } },
      };
      current = state;
      await dispatchStepTask(stateDir, runId, {
        stepId,
        attempt: 1,
        executionId: `e-${stepId}`,
        fact: fact("step.start", "exec e attempt 1", stepId),
        runState: state,
        idempotencyKey: `dispatch:${stepId}:1`,
      });
    }

    const after = await readRecordSeq(p);
    // One commit per step. A separate pre-commit of the `dispatched` status
    // would make this 2N and reopen the window where a step is dispatched with
    // no task to dispatch to.
    expect((after ?? 0) - (before ?? 0)).toBe(steps.length);

    // The invariant that window would break: every dispatched step has its task
    // and its key in the same record.
    const record = (await loadRunState(p))!;
    const refs = await loadRunTaskRefs(stateDir, runId);
    for (const stepId of steps) {
      expect(record.steps[stepId]?.status).toBe("dispatched");
      expect(record.processed_intent_keys).toContain(`dispatch:${stepId}:1`);
      expect(refs?.step_tasks[stepId]?.task_id).toBeTruthy();
    }
  }, 60_000);

  test("advancing a closed run does not throw on its terminal tasks", async () => {
    const runId = "run-closed-advance";
    const p = paths(stateDir, runId);
    await initRunDir(p);
    const chain = makeChain("closed-chain");
    const run = initialRunState(chain, runId);
    await saveRunState(p, run);
    await ensureChainRunTask(stateDir, runId, { chain_id: chain.chain_id });
    await dispatchStepTask(stateDir, runId, { stepId: "explorer", attempt: 1, executionId: "e1" });

    const closed: RunState = {
      ...run,
      status: "closed_pass",
      reviewer_verdict: "PASS",
      close_reason: "all criteria met",
      steps: {
        ...run.steps,
        explorer: { ...run.steps.explorer!, status: "satisfied", attempts: 1 },
      },
    };
    await commitChain(p.stateDir, runId, {
      runState: closed,
      document: projectChainDocument(chain, closed),
      settleRun: { status: "completed" },
    });

    // A second advance after the run task is terminal must be a no-op on the
    // task and must not throw `Task N is terminal`.
    await expect(
      commitChain(p.stateDir, runId, {
        runState: closed,
        document: projectChainDocument(chain, closed),
        settleRun: { status: "completed" },
      }),
    ).resolves.toBeDefined();
  }, 60_000);
});

describe("a multi-intent dispatch batch keeps every step in the record (XTRM-1288)", () => {
  test("both steps keep their dispatched status and their idempotency key", async () => {
    const runId = "run-batch";
    const p = paths(stateDir, runId);
    await initRunDir(p);
    const chain = makeChain("batch-chain");
    const run = initialRunState(chain, runId);
    await saveRunState(p, run);

    const steps = ["explorer", "observability"] as const;
    const batchRun: RunState = {
      ...run,
      steps: {
        ...run.steps,
        ...Object.fromEntries(
          steps.map((id) => [id, { ...run.steps[id]!, status: "ready" as const }]),
        ),
      },
    };
    const intents: SchedulerIntent[] = steps.map((id) => ({
      kind: "dispatch" as const,
      participant_id: `${chain.chain_id}::${id}`,
      step_id: id,
      attempt: 1,
      idempotency_key: `dispatch:${id}:1`,
      reason: "test batch",
    }));

    const { runToCompletion } = await import("../src/chain/scheduler.ts");
    let reduceCalls = 0;
    let dispatchCalls = 0;
    await runToCompletion(
      {
        paths: p,
        chain,
        channelId: `chain:${chain.chain_id}`,
        targetRepo: stateDir,
        onFact: () => {},
        maxIterations: 1,
        // One batch of two dispatches, then no further intents: this is the
        // shape the real reducer produces when two advisors are ready at once.
        reduce: () => {
          reduceCalls += 1;
          if (reduceCalls > 1) return { newRunState: batchRun, intents: [], logs: [] };
          return { newRunState: batchRun, intents, logs: [] };
        },
        dispatch: async (args) => {
          dispatchCalls += 1;
          return {
            execution_id: args.identity.execution_id,
            agent_end_ok: true,
            final_state_message_count: 1,
          } as never;
        },
      },
      "batch brief",
    );

    expect(dispatchCalls).toBe(2);
    const record = (await loadRunState(p))!;
    // The defect: each commit rebuilt the state from the reduced one, so only
    // the LAST key survived and the earlier step's `dispatched` mark was lost.
    for (const id of steps) {
      expect(record.processed_intent_keys).toContain(`dispatch:${id}:1`);
    }
    const refs = await loadRunTaskRefs(stateDir, runId);
    for (const id of steps) {
      expect(refs?.step_tasks[id]?.task_id).toBeTruthy();
    }
  }, 60_000);
});
