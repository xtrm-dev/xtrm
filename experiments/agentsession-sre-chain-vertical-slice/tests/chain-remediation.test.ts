/**
 * Declared remediation and verdict routing (ADR-010 §6, §7 — XTRM-1291).
 *
 * Proves, arm by arm, that the reducer reads the chain declaration instead of
 * owning policy:
 *
 *   1. an authored cap of 1 escalates on the SECOND PARTIAL;
 *   2. default policy [resume, fresh] → attempt 1 resumes the SAME session,
 *      attempt 2 dispatches a NEW execution of the SAME participant, and a
 *      third PARTIAL escalates;
 *   3. `partial` is a first-class route verdict, and a chain that routes it to
 *      a named step runs that step;
 *   4. no satisfaction table and no hard-coded cap remain in the reducer;
 *   5. the SRE chain's behaviour is unchanged (parity test).
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { reduceChain, initialRunState } from "../src/chain/reducer.ts";
import { newResolvedChain } from "../src/chain/topology.ts";
import {
  InlineTopologySchema,
  JsonChainSourceSchema,
  VerdictRouteSchema,
  remediationModeAt,
  DEFAULT_REMEDIATION_MODES,
  normalizeJsonSource,
} from "../src/chain-contracts/index.ts";
import { compileChain } from "../src/chain-compiler/index.ts";
import type {
  AuthoritativeInputs,
  ChainStep,
  EvidenceEnvelope,
  ParticipantRole,
  ResolvedChain,
} from "../src/chain/types.ts";
import { executionId, nowIso, participantId } from "../src/util/ids.ts";

const CHAIN_ID = "chain-test";

function seedChain(): ResolvedChain {
  return newResolvedChain({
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
}

/**
 * The same chain, but with the gate declaring NO mode list — so the documented
 * default policy [resume, fresh] applies. The SRE chain itself states
 * [fresh, fresh] because this slice cannot resume; the default policy still has
 * to be honoured for a chain that does not state anything.
 */
function seedChainWithDefaultPolicy(): ResolvedChain {
  const base = seedChain();
  return {
    ...base,
    topology: base.topology.map((s) => {
      if (s.step_id !== "reviewer" || !s.remediation) return s;
      const { modes: _modes, ...rest } = s.remediation;
      return { ...s, remediation: rest };
    }),
  };
}

function ev(step: string, kind: EvidenceEnvelope["kind"], summary = "s"): EvidenceEnvelope {
  return {
    evidence_id: `ev-${step}-${kind}-${summary}`,
    chain_id: CHAIN_ID,
    producer_participant_id: `${CHAIN_ID}::${step}`,
    producer_role: "explorer" as ParticipantRole,
    step_id: step,
    execution_id: "exec-0",
    kind,
    summary,
    schema_version: 1,
    body_ref: `body-${step}.json`,
    created_at: nowIso(),
    scope_refs: [],
  };
}

function project(all: EvidenceEnvelope[]) {
  const by_step: Record<string, EvidenceEnvelope[]> = {};
  const by_kind: Record<string, EvidenceEnvelope[]> = {};
  for (const e of all) {
    (by_step[e.step_id] ??= []).push(e);
    (by_kind[e.kind] ??= []).push(e);
  }
  return { all, by_step, by_kind } as AuthoritativeInputs["evidence"];
}

const noChan = {
  messages: [],
  unread: [],
  system_done_seen: false,
  last_message_id: undefined,
  escalation_pending: false,
} as unknown as AuthoritativeInputs["channel"];

/** Run state with every step up to and including the gate satisfied, gate produced_result. */
function reviewPending(chain: ResolvedChain, run = initialRunState(chain, "run-x")) {
  for (const s of ["coordinator-entry", "explorer", "observability", "diagnostician"]) {
    const st = run.steps[s];
    if (st) st.status = "satisfied";
  }
  const gate = run.steps[chain.reviewer_step_id];
  if (gate) gate.status = "produced_result";
  return run;
}

function verdictEvidence(verdict: string): EvidenceEnvelope[] {
  return [
    ev("coordinator-entry", "coordinator.decision"),
    ev("explorer", "topology.map"),
    ev("observability", "observability.snapshot"),
    ev("diagnostician", "diagnostician.report"),
    ev(chain_gate_id(), "reviewer.verdict", `${verdict}: detail`),
  ];
}

function chain_gate_id(): string {
  return "reviewer";
}

// ---------------------------------------------------------------------------
// 1. Authored cap of 1 — second PARTIAL escalates
// ---------------------------------------------------------------------------

describe("declared remediation: an authored cap of 1 is enough for one loop", () => {
  test("second PARTIAL escalates because the DECLARATION says 1, not because of a code constant", () => {
    const base = seedChain();
    const chain: ResolvedChain = {
      ...base,
      topology: base.topology.map((s) =>
        s.step_id === "reviewer" ? { ...s, remediation: { ...s.remediation!, max_iterations: 1 } } : s,
      ),
    };
    const evs = project(verdictEvidence("PARTIAL"));

    // first PARTIAL → the single declared loop is spent
    const first = reduceChain({
      chain,
      runState: reviewPending(chain),
      evidence: evs,
      channel: noChan,
      now: nowIso(),
    });
    expect(first.newRunState.steps["diagnostician"]!.remediation_loops).toBe(1);
    expect(first.newRunState.status).not.toBe("escalated");

    // second PARTIAL → exhausted under a cap of 1
    const second = reduceChain({
      chain,
      runState: reviewPending(chain, first.newRunState),
      evidence: evs,
      channel: noChan,
      now: nowIso(),
    });
    expect(second.newRunState.steps["diagnostician"]!.remediation_loops).toBe(1);
    expect(second.newRunState.status).toBe("escalated");
    expect(second.newRunState.exhaustion_disposition).toBe("escalate");
    expect(second.newRunState.steps["coordinator-close"]!.status).toBe("ready");
  });

  test("on_exhausted=fail records the fail disposition so the close is closed_fail, never a PASS", () => {
    const base = seedChain();
    const chain: ResolvedChain = {
      ...base,
      topology: base.topology.map((s) =>
        s.step_id === "reviewer"
          ? { ...s, remediation: { ...s.remediation!, max_iterations: 1, on_exhausted: "fail" as const } }
          : s,
      ),
    };
    const evs = project(verdictEvidence("PARTIAL"));
    const first = reduceChain({
      chain,
      runState: reviewPending(chain),
      evidence: evs,
      channel: noChan,
      now: nowIso(),
    });
    const second = reduceChain({
      chain,
      runState: reviewPending(chain, first.newRunState),
      evidence: evs,
      channel: noChan,
      now: nowIso(),
    });
    expect(second.newRunState.status).toBe("escalated");
    expect(second.newRunState.exhaustion_disposition).toBe("fail");

    // coordinator-close produces its decision → terminal status honours the arm
    const closeRun = second.newRunState;
    closeRun.steps["coordinator-close"]!.status = "produced_result";
    const closed = reduceChain({
      chain,
      runState: closeRun,
      evidence: project([...verdictEvidence("PARTIAL"), ev("coordinator-close", "coordinator.decision")]),
      channel: noChan,
      now: nowIso(),
    });
    expect(closed.newRunState.status).toBe("closed_fail");
  });
});

// ---------------------------------------------------------------------------
// 2. Arm-by-arm default policy: resume → fresh → escalate
// ---------------------------------------------------------------------------

describe("default policy [resume, fresh]: one arm per loop, then escalate", () => {
  test("default mode list is resume then fresh, and repeats its last element", () => {
    expect([...DEFAULT_REMEDIATION_MODES]).toEqual(["resume", "fresh"]);
    expect(remediationModeAt(undefined, 1)).toBe("resume");
    expect(remediationModeAt(undefined, 2)).toBe("fresh");
    expect(remediationModeAt(undefined, 3)).toBe("fresh");
    expect(remediationModeAt(["fresh"], 1)).toBe("fresh");
  });

  test("attempt 1 resumes the same session; attempt 2 dispatches a new execution; attempt 3 escalates", () => {
    const chain = seedChainWithDefaultPolicy();
    expect(chain.topology.find((s) => s.step_id === "reviewer")!.remediation!.modes).toBeUndefined();
    const evs = project(verdictEvidence("PARTIAL"));
    const pid = participantId(CHAIN_ID, "sre-diagnostician");

    // --- arm 1: first PARTIAL → RESUME the same participant session
    const r1 = reduceChain({
      chain,
      runState: reviewPending(chain),
      evidence: evs,
      channel: noChan,
      now: nowIso(),
    });
    const diag1 = r1.newRunState.steps["diagnostician"]!;
    expect(diag1.remediation_loops).toBe(1);
    expect(diag1.participant_id).toBe(pid);
    const resumeIntent = r1.intents.find((i) => i.step_id === "diagnostician");
    expect(resumeIntent?.kind).toBe("resume");
    expect(resumeIntent?.attempt).toBe(2);
    expect(resumeIntent?.payload).toMatchObject({ mode: "resume", verdict: "partial", loop: 1 });

    // the gate re-arms so it re-evaluates the re-entered step
    expect(r1.newRunState.steps["reviewer"]!.status).toBe("waiting");
    expect(r1.newRunState.steps["reviewer"]!.attempts).toBe(2);

    // --- arm 2: second PARTIAL → FRESH dispatch (new execution_id, same participant_id)
    const r2 = reduceChain({
      chain,
      runState: reviewPending(chain, r1.newRunState),
      evidence: evs,
      channel: noChan,
      now: nowIso(),
    });
    const diag2 = r2.newRunState.steps["diagnostician"]!;
    expect(diag2.remediation_loops).toBe(2);
    expect(diag2.participant_id).toBe(pid); // logical identity is stable
    const freshIntent = r2.intents.find((i) => i.step_id === "diagnostician");
    expect(freshIntent?.kind).toBe("dispatch");
    expect(freshIntent?.attempt).toBe(3);
    expect(freshIntent?.payload).toMatchObject({ mode: "fresh", verdict: "partial", loop: 2 });
    // ADR-003 §3: a fresh attempt advances execution_id, never participant_id
    expect(executionId(pid, freshIntent!.attempt)).not.toBe(executionId(pid, resumeIntent!.attempt));

    // --- arm 3: third PARTIAL → budget spent, escalate (never an invented PASS)
    const r3 = reduceChain({
      chain,
      runState: reviewPending(chain, r2.newRunState),
      evidence: evs,
      channel: noChan,
      now: nowIso(),
    });
    expect(r3.newRunState.steps["diagnostician"]!.remediation_loops).toBe(2);
    expect(r3.newRunState.status).toBe("escalated");
    expect(r3.newRunState.reviewer_verdict).toBe("PARTIAL");
    expect(r3.newRunState.status).not.toBe("closed_pass");
  });
});

// ---------------------------------------------------------------------------
// 3. `partial` is a first-class route verdict
// ---------------------------------------------------------------------------

/** Runtime ChainStep from an authored definition — test-local bridge, role = specialist name. */
function runtimeChainFromSource(name: string, topology: unknown): ResolvedChain {
  const source = JsonChainSourceSchema.parse({
    schema_version: "xtrm.chain-source.v1",
    source_kind: "json",
    source_id: name,
    name,
    version: "1.0.0",
    provenance: { origin: `test:${name}` },
    topology,
    source_metadata: {},
  });
  const definition = normalizeJsonSource(source);
  const resolved = compileChain(definition);
  const frozen = resolved.frozen_topology as {
    entry_step: string;
    steps: Array<Record<string, any>>;
  };
  const topologySteps: ChainStep[] = frozen.steps.map((s) => ({
    step_id: s.step_id,
    role: (s.specialist?.name ?? s.executor?.ref ?? s.step_id) as ParticipantRole,
    class: s.class,
    needs: [...(s.depends_on ?? [])],
    model: "test/model",
    ...(s.routes ? { routes: s.routes } : {}),
    ...(s.remediation ? { remediation: s.remediation } : {}),
    ...(s.result_requirements ? { result_requirements: s.result_requirements } : {}),
  }));
  return {
    chain_id: CHAIN_ID,
    root_bead_id: "bd-root",
    topology: topologySteps,
    entry_step_id: frozen.entry_step,
    close_step_id: topologySteps.at(-1)!.step_id,
    reviewer_step_id: topologySteps.find((s) => s.class === "gate")!.step_id,
    diagnostician_step_id: topologySteps.find((s) => s.class === "step")!.step_id,
    created_at: nowIso(),
    fingerprint: {
      pi_package: { name: "pi", version: "0" },
      beads_version: "bd 0",
      experiment_source_dir: "/dev/null",
      experiment_source_dirty: false,
      baseline_specialists: [],
    },
  };
}

describe("partial route: a chain can send PARTIAL to a named step", () => {
  test("VerdictRouteSchema accepts verdict 'partial'", () => {
    const parsed = VerdictRouteSchema.parse({ gate: "g", verdict: "partial", target: "t" });
    expect(parsed.verdict).toBe("partial");
    expect(() => VerdictRouteSchema.parse({ gate: "g", verdict: "maybe", target: "t" })).toThrow();
  });

  test("a definition routing PARTIAL to a named step runs that step instead of remediating", () => {
    const topology = InlineTopologySchema.parse({
      entry_step: "entry",
      policy: {},
      steps: [
        { step_id: "entry", class: "coordinator", specialist: { name: "chain-coordinator" }, depends_on: [] },
        {
          step_id: "assess",
          class: "gate",
          specialist: { name: "reviewer" },
          depends_on: ["entry"],
          routes: [
            { gate: "assess", verdict: "pass", target: "close" },
            { gate: "assess", verdict: "partial", target: "rework" },
          ],
        },
        { step_id: "rework", class: "step", specialist: { name: "explorer" }, depends_on: ["assess"] },
        { step_id: "close", class: "coordinator", specialist: { name: "chain-coordinator" }, depends_on: ["rework"] },
      ],
    });
    const chain = runtimeChainFromSource("partial-route-chain", topology);
    expect(chain.topology.find((s) => s.step_id === "assess")!.routes).toContainEqual({
      gate: "assess",
      verdict: "partial",
      target: "rework",
    });

    const run = initialRunState(chain, "run-p");
    run.steps["entry"]!.status = "satisfied";
    run.steps["assess"]!.status = "produced_result";
    const evs = project([
      ev("entry", "coordinator.decision"),
      ev("assess", "reviewer.verdict", "PARTIAL: needs rework"),
    ]);
    const { newRunState, intents } = reduceChain({
      chain,
      runState: run,
      evidence: evs,
      channel: noChan,
      now: nowIso(),
    });
    expect(newRunState.partial_route_taken).toEqual(["assess"]);
    expect(newRunState.steps["rework"]!.status).toBe("ready");
    expect(newRunState.steps["rework"]!.remediation_loops).toBe(0); // a route, not a loop
    expect(intents.some((i) => i.step_id === "rework" && i.kind === "dispatch")).toBe(true);
    expect(newRunState.status).not.toBe("escalated");
  });
});

// ---------------------------------------------------------------------------
// 4. No policy left in the reducer, and SRE behaviour unchanged
// ---------------------------------------------------------------------------

describe("the reducer carries no chain policy", () => {
  const reducerSource = readFileSync(join(import.meta.dir, "..", "src", "chain", "reducer.ts"), "utf-8");

  test("no satisfyOn table and no MAX_REMEDIATION_LOOPS constant remain", () => {
    expect(reducerSource).not.toMatch(/satisfyOn/);
    expect(reducerSource).not.toMatch(/MAX_REMEDIATION_LOOPS/);
  });

  test("satisfaction comes from the definition: a step without its declared kind is NOT satisfied", () => {
    const chain = seedChain();
    const run = initialRunState(chain, "run-s");
    run.steps["coordinator-entry"]!.status = "satisfied";
    run.steps["explorer"]!.status = "produced_result";
    // declared kind is topology.map; an unrelated kind must not satisfy it
    const { newRunState } = reduceChain({
      chain,
      runState: run,
      evidence: project([ev("explorer", "sre_exec.result")]),
      channel: noChan,
      now: nowIso(),
    });
    expect(newRunState.steps["explorer"]!.status).toBe("produced_result");
  });

  test("the declared kind DOES satisfy it (definition-driven, not table-driven)", () => {
    const chain = seedChain();
    const run = initialRunState(chain, "run-s2");
    run.steps["coordinator-entry"]!.status = "satisfied";
    run.steps["explorer"]!.status = "produced_result";
    const { newRunState } = reduceChain({
      chain,
      runState: run,
      evidence: project([ev("explorer", "topology.map")]),
      channel: noChan,
      now: nowIso(),
    });
    expect(newRunState.steps["explorer"]!.status).toBe("satisfied");
  });

  test("the SRE chain declares the same verdict vocabulary it routes (parity harness covers byte equality)", () => {
    const chain = seedChain();
    const gate = chain.topology.find((s) => s.step_id === "reviewer")!;
    expect(gate.routes?.map((r) => r.verdict)).toEqual(["pass", "fail"]);
    expect(gate.remediation).toMatchObject({ back_to: "diagnostician", max_iterations: 2, modes: ["fresh", "fresh"], on_exhausted: "escalate" });
    for (const step of chain.topology) {
      expect(step.result_requirements?.evidence_kinds?.length).toBeGreaterThan(0);
    }
  });
});
