/**
 * End-to-end scheduler loop with a stubbed activation executor (review
 * finding 2: "the reducer emits `resume` but the only consumer drops it").
 *
 * The pure reducer and the intent routing are covered elsewhere. This file
 * drives the REAL `runToCompletion` loop — reduce, execute, persist, repeat —
 * with a stub in place of the Pi AgentSession, and proves:
 *
 *   1. a chain that declares the documented default policy [resume, fresh]
 *      RUNS TO CLOSURE: no 40-iteration bail, and the escalation that ends it
 *      is the authored one;
 *   2. attempt 1 resumes the session file the previous attempt persisted,
 *      attempt 2 dispatches a NEW execution of the SAME participant;
 *   3. a resume intent with no persisted session fails closed with its reason
 *      instead of silently dispatching a fresh session.
 */

import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runToCompletion } from "../src/chain/scheduler.ts";
import { initialRunState } from "../src/chain/reducer.ts";
import { newResolvedChain } from "../src/chain/topology.ts";
import { initRunDir, loadRunState, paths, saveRunState } from "../src/chain/store.ts";
import { publishEvidence } from "../src/evidence/index.ts";
import type { EvidenceEnvelope, ResolvedChain, RuntimeFact } from "../src/chain/types.ts";
import type { DispatchArgs, DispatchResult } from "../src/agents/bridge.ts";

const CHAIN_ID = "chain-e2e";
const TARGET_REPO = "/tmp/chain-e2e-target";

function chainWithModes(modes: Array<"resume" | "fresh"> | undefined): ResolvedChain {
  const base = newResolvedChain({
    chain_id: CHAIN_ID,
    root_bead_id: "bd-root",
    fingerprint: {
      pi_package: { name: "pi", version: "0" },
      beads_version: "bd 0",
      experiment_source_dir: "/dev/null",
      experiment_source_dirty: false,
      baseline_specialists: [],
    },
  });
  return {
    ...base,
    topology: base.topology.map((s) => {
      if (s.step_id !== "reviewer" || !s.remediation) return s;
      const { modes: _omit, ...rest } = s.remediation;
      return { ...s, remediation: modes ? { ...rest, modes: [...modes] } : rest };
    }),
  };
}

interface Recorder {
  calls: Array<{ step_id: string; attempt: number; mode?: string; resumePiSessionFile?: string }>;
  facts: RuntimeFact[];
  /** Session file each attempt "persisted"; keyed by step_id. */
  stubSessionFile: (stepId: string, attempt: number) => string | undefined;
}

/**
 * Serialize the stub's run-state mutations. The scheduler dispatches a batch of
 * intents in parallel; a stub that returns instantly would race its own
 * read-modify-write of run_state (a pre-existing property of the loop, not of
 * the resume arm), so the stub queues its activations instead.
 */
function makeQueue() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const next = tail.then(fn, fn);
    tail = next.catch(() => {});
    return next as Promise<T>;
  };
}

function publish(args: DispatchArgs, kind: EvidenceEnvelope["kind"], summary: string) {
  return publishEvidence({
    paths: args.paths,
    chainId: CHAIN_ID,
    stepId: args.identity.step_id,
    producerParticipantId: args.identity.participant_id,
    producerRole: args.identity.role,
    executionId: args.identity.execution_id,
    kind,
    summary,
    body: { summary },
  });
}

describe("runToCompletion executes the resume arm instead of dropping it", () => {
  test("a [resume, fresh] chain closes; attempt 1 resumes, attempt 2 is a fresh execution", async () => {
    const dir = await mkdtemp(join(tmpdir(), "chain-e2e-"));
    try {
      const chain = chainWithModes(undefined); // documented default [resume, fresh]
      const gate = chain.topology.find((s) => s.step_id === "reviewer")!;
      expect(gate.remediation!.modes).toBeUndefined();
      expect(gate.remediation!.max_iterations).toBe(2);

      const p = paths(dir, "run-e2e");
      await initRunDir(p);
      await saveRunState(p, initialRunState(chain, "run-e2e"));

      const calls: Array<{ step_id: string; attempt: number; resumePiSessionFile?: string }> = [];
      const facts: RuntimeFact[] = [];
      let verdictIdx = 0;
      const verdicts = ["PARTIAL", "PARTIAL", "PARTIAL", "PASS"];

      const enqueue = makeQueue();
      const dispatch = (args: DispatchArgs): Promise<DispatchResult> => enqueue(async () => {
        calls.push({
          step_id: args.identity.step_id,
          attempt: args.identity.attempt,
          resumePiSessionFile: args.resumePiSessionFile,
        });
        const step = args.identity.step_id;
        if (step === "coordinator-entry" || step === "coordinator-close") {
          await publish(args, "coordinator.decision", "decision");
        } else if (step === "explorer") {
          await publish(args, "topology.map", "map");
        } else if (step === "observability") {
          await publish(args, "observability.snapshot", "snapshot");
        } else if (step === "diagnostician") {
          await publish(args, "diagnostician.report", `report attempt ${args.identity.attempt}`);
        } else if (step === "reviewer") {
          const verdict = verdicts[Math.min(verdictIdx, verdicts.length - 1)]!;
          verdictIdx += 1;
          // ESCALATION is the authored terminal arm: after the second loop the
          // chain escalates and coordinator-close runs. Keep PARTIAL until then.
          await publish(args, "reviewer.verdict", `${verdict}: detail`);
        }
        const sessionFile = `${dir}/pi-agent/sessions/${step}-attempt-${args.identity.attempt}.jsonl`;
        return {
          execution_id: args.identity.execution_id,
          pi_session_id: `pi-${step}-${args.identity.attempt}`,
          session_file: sessionFile,
          agent_end_ok: true,
          final_state_message_count: 1,
        };
      });

      await runToCompletion(
        {
          paths: p,
          chain,
          channelId: "ch-e2e",
          targetRepo: TARGET_REPO,
          onFact: (f) => facts.push(f),
          dispatch,
        },
        "incident brief",
      );

      const run = (await loadRunState(p))!;
      // 1) it closed — the loop never bailed at maxIterations
      expect(facts.some((f) => /scheduler hit max iterations/.test(f.detail ?? ""))).toBe(false);
      expect(run.status.startsWith("closed_")).toBe(true);

      // 2) the remediation arms actually ran
      const diagCalls = calls.filter((c) => c.step_id === "diagnostician");
      expect(diagCalls.map((c) => c.attempt)).toEqual([1, 2, 3]);
      // attempt 2 is the RESUME arm: it reopened the session file attempt 1 wrote
      expect(diagCalls[1]!.resumePiSessionFile).toBe(
        `${dir}/pi-agent/sessions/diagnostician-attempt-1.jsonl`,
      );
      // attempt 3 is the FRESH arm: a new execution of the SAME participant
      expect(diagCalls[2]!.resumePiSessionFile).toBeUndefined();
      expect(run.steps["diagnostician"]!.remediation_loops).toBe(2);
      expect(run.steps["diagnostician"]!.participant_id).toBe(`${CHAIN_ID}::sre-diagnostician`);
      expect(run.steps["diagnostician"]!.last_execution_id).toBe(
        `exec-${`${CHAIN_ID}::sre-diagnostician`.replace(/[^a-z0-9]+/gi, "-")}-3`,
      );
      // the persisted session pointer advanced with each attempt
      expect(run.steps["diagnostician"]!.last_pi_session_file).toBe(
        `${dir}/pi-agent/sessions/diagnostician-attempt-3.jsonl`,
      );
      // the authored terminal arm is the reason the chain escalated
      expect(run.exhaustion_disposition).toBe("escalate");
      expect(run.close_reason).toBeDefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a resume intent with no persisted session fails closed with its reason", async () => {
    const dir = await mkdtemp(join(tmpdir(), "chain-e2e-fail-"));
    try {
      // Declare a single resume arm; the stub never persists a session file.
      const chain = chainWithModes(["resume"]);
      const p = paths(dir, "run-fail");
      await initRunDir(p);
      await saveRunState(p, initialRunState(chain, "run-fail"));

      const facts: RuntimeFact[] = [];
      const calls: DispatchArgs[] = [];
      let verdictIdx = 0;
      const enqueue = makeQueue();
      const dispatch = (args: DispatchArgs): Promise<DispatchResult> => enqueue(async () => {
        calls.push(args);
        const step = args.identity.step_id;
        if (step === "coordinator-entry" || step === "coordinator-close") {
          await publish(args, "coordinator.decision", "decision");
        } else if (step === "explorer") {
          await publish(args, "topology.map", "map");
        } else if (step === "observability") {
          await publish(args, "observability.snapshot", "snapshot");
        } else if (step === "diagnostician") {
          await publish(args, "diagnostician.report", `report attempt ${args.identity.attempt}`);
        } else if (step === "reviewer") {
          verdictIdx += 1;
          await publish(args, "reviewer.verdict", "PARTIAL: detail");
        }
        return {
          execution_id: args.identity.execution_id,
          pi_session_id: `pi-${step}`,
          // deliberately NO session_file: storage cannot honour a resume
          agent_end_ok: true,
          final_state_message_count: 1,
        };
      });

      await runToCompletion(
        { paths: p, chain, channelId: "ch-fail", targetRepo: TARGET_REPO, onFact: (f) => facts.push(f), dispatch },
        "incident brief",
      );

      const run = (await loadRunState(p))!;
      expect(facts.some((f) => /scheduler hit max iterations/.test(f.detail ?? ""))).toBe(false);
      expect(facts.some((f) => /no recorded Pi session file/.test(f.detail ?? ""))).toBe(true);
      expect(run.status).toBe("blocked");
      expect(facts.some((f) => /failed step\(s\): diagnostician/.test(f.detail ?? ""))).toBe(true);
      expect(run.status).not.toBe("escalated");
      expect(run.steps["diagnostician"]!.status).toBe("failed");
      expect(run.steps["diagnostician"]!.last_error).toContain("no recorded Pi session file");
      // the declaration was not silently downgraded to a fresh session
      const diagAttempts = calls.filter((c) => c.identity.step_id === "diagnostician").map((c) => c.identity.attempt);
      expect(diagAttempts).toEqual([1]);
      expect(verdictIdx).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
