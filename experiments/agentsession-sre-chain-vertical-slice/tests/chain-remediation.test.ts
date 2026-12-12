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
 * the ADR-010 §6 default [resume, fresh] explicitly (the scheduler routes
 * resume); the default policy still has to be honoured for a chain that does
 * not state anything.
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
    // ADR-003 §3: the effective execution identity advances with the attempt and
    // is derived from the SAME participant id (a fresh attempt is new
    // execution_id + identical participant_id, never a new participant).
    expect(executionId(diag2.participant_id, freshIntent!.attempt)).not.toBe(
      executionId(diag1.participant_id, resumeIntent!.attempt),
    );
    // The encoding belongs to ids.ts, so this test does not re-implement it.
    // What ADR-003 §3 requires here is that the attempt is the segment that
    // advances: the id for attempt 3 is the id for participant `pid` at
    // attempt 3, and it is not the attempt-1 id asserted unequal above.
    expect(executionId(pid, freshIntent!.attempt).endsWith("-3")).toBe(true);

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

/** A chain whose gate routes PARTIAL to a named step instead of remediating. */
function partialRouteChain(): ResolvedChain {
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
  return runtimeChainFromSource("partial-route-chain", topology);
}

describe("partial route: a chain can send PARTIAL to a named step", () => {
  test("VerdictRouteSchema accepts verdict 'partial'", () => {
    const parsed = VerdictRouteSchema.parse({ gate: "g", verdict: "partial", target: "t" });
    expect(parsed.verdict).toBe("partial");
    expect(() => VerdictRouteSchema.parse({ gate: "g", verdict: "maybe", target: "t" })).toThrow();
  });

  test("a definition routing PARTIAL to a named step runs that step instead of remediating", () => {
    const chain = partialRouteChain();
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

    // --- reduce 1: the route fires, the gate HOLDS, only the target dispatches
    const r1 = reduceChain({ chain, runState: run, evidence: evs, channel: noChan, now: nowIso() });
    expect(r1.newRunState.partial_route_taken).toEqual(["assess"]);
    expect(r1.newRunState.pending_route_by_gate).toEqual({ assess: "rework" });
    expect(r1.newRunState.steps["rework"]!.status).toBe("ready");
    expect(r1.newRunState.steps["rework"]!.remediation_loops).toBe(0); // a route, not a loop
    const firstDispatched = r1.intents.filter((i) => i.kind === "dispatch").map((i) => i.step_id).sort();
    expect(firstDispatched).toEqual(["rework"]);
    // the gate must NOT be re-armed in the same reduce as its route target
    expect(r1.newRunState.steps["assess"]!.status).toBe("waiting");
    expect(r1.intents.some((i) => i.step_id === "assess")).toBe(false);
    expect(r1.newRunState.status).not.toBe("escalated");

    // --- reduce 2: the host recorded the dispatch (keys persisted, step marked
    //     dispatched) but the target has produced no evidence yet, so the gate
    //     is still held and cannot re-judge the routed evidence
    const afterDispatch = {
      ...r1.newRunState,
      processed_intent_keys: [
        ...r1.newRunState.processed_intent_keys,
        ...r1.intents.map((i) => i.idempotency_key),
      ],
      steps: {
        ...r1.newRunState.steps,
        rework: { ...r1.newRunState.steps["rework"]!, status: "dispatched" as const },
      },
    };
    const r2 = reduceChain({
      chain,
      runState: afterDispatch,
      evidence: evs,
      channel: noChan,
      now: nowIso(),
    });
    expect(r2.newRunState.pending_route_by_gate).toEqual({ assess: "rework" });
    expect(r2.newRunState.steps["assess"]!.status).toBe("waiting");
    expect(r2.intents.some((i) => i.step_id === "assess")).toBe(false);
    expect(r2.newRunState.status).not.toBe("escalated");
    expect(r2.newRunState.reviewer_verdict).toBe("PARTIAL"); // judged once, not re-judged stale
    expect(r2.intents.length).toBe(0); // rework already dispatched, gate held

    // --- reduce 3: rework produced its evidence → the hold clears and the gate
    //     becomes a routing candidate again
    const afterRework = {
      ...r2.newRunState,
      steps: {
        ...r2.newRunState.steps,
        rework: { ...r2.newRunState.steps["rework"]!, status: "produced_result" as const },
      },
    };
    const r3 = reduceChain({
      chain,
      runState: afterRework,
      evidence: project([
        ev("entry", "coordinator.decision"),
        ev("assess", "reviewer.verdict", "PARTIAL: needs rework"),
        ev("rework", "topology.map", "rework done"),
      ]),
      channel: noChan,
      now: nowIso(),
    });
    expect(r3.newRunState.steps["rework"]!.status).toBe("satisfied");
    expect(r3.newRunState.pending_route_by_gate).toEqual({});
    expect(r3.newRunState.steps["assess"]!.status).toBe("ready");
    expect(r3.intents.some((i) => i.step_id === "assess" && i.kind === "dispatch")).toBe(true);
    expect(r3.newRunState.partial_route_taken).toEqual(["assess"]); // route fires once
    expect(r3.newRunState.status).not.toBe("escalated");
  });

  test("a route target that FAILED escalates instead of holding the gate forever", () => {
    const chain = partialRouteChain();
    const run = initialRunState(chain, "run-pfail");
    run.steps["entry"]!.status = "satisfied";
    run.steps["assess"]!.status = "produced_result";
    const evs = project([
      ev("entry", "coordinator.decision"),
      ev("assess", "reviewer.verdict", "PARTIAL: needs rework"),
    ]);
    const r1 = reduceChain({ chain, runState: run, evidence: evs, channel: noChan, now: nowIso() });
    expect(r1.newRunState.pending_route_by_gate).toEqual({ assess: "rework" });

    const failedTarget = {
      ...r1.newRunState,
      steps: {
        ...r1.newRunState.steps,
        rework: {
          ...r1.newRunState.steps["rework"]!,
          status: "failed" as const,
          last_error: "agent crashed",
        },
      },
    };
    const r2 = reduceChain({ chain, runState: failedTarget, evidence: evs, channel: noChan, now: nowIso() });
    expect(r2.newRunState.status).toBe("escalated");
    expect(r2.newRunState.pending_route_by_gate).toEqual({});
    expect(r2.logs.some((l) => /declared partial route target rework failed/.test(l.detail ?? ""))).toBe(true);
  });
});

describe("precedence: a gate declaring BOTH a partial route and a remediation", () => {
  /**
   * The recorded precedence (chain-source.ts docblock) must match the code and
   * be covered by a test. Implemented order for the PARTIAL verdict:
   *   1. the authored `partial` route fires exactly once;
   *   2. subsequent PARTIAL verdicts consume the bounded remediation budget;
   *   3. exhaustion applies the authored terminal arm.
   * A declaration that carries both is therefore not ambiguous: the route is the
   * first arm, the loop is the repeat arm.
   */
  const topology = InlineTopologySchema.parse({
    entry_step: "entry",
    policy: {},
    steps: [
      { step_id: "entry", class: "coordinator", specialist: { name: "chain-coordinator" }, depends_on: [] },
      { step_id: "diag", class: "step", specialist: { name: "explorer" }, depends_on: ["entry"] },
      {
        step_id: "assess",
        class: "gate",
        specialist: { name: "reviewer" },
        depends_on: ["diag"],
        routes: [
          { gate: "assess", verdict: "pass", target: "close" },
          { gate: "assess", verdict: "partial", target: "rework" },
        ],
        remediation: {
          back_to: "diag",
          max_iterations: 1,
          modes: ["fresh"],
          on_exhausted: "escalate",
        },
      },
      { step_id: "rework", class: "step", specialist: { name: "explorer" }, depends_on: ["assess"] },
      { step_id: "close", class: "coordinator", specialist: { name: "chain-coordinator" }, depends_on: ["rework"] },
    ],
  });
  const chain = runtimeChainFromSource("route-and-remediation", topology);
  const partialEv = (extra: EvidenceEnvelope[] = []) =>
    project([
      ev("entry", "coordinator.decision"),
      ev("diag", "diagnostician.report"),
      ev("assess", "reviewer.verdict", "PARTIAL: not yet"),
      ...extra,
    ]);

  function gatePending(run = initialRunState(chain, "run-both")) {
    run.steps["entry"]!.status = "satisfied";
    run.steps["diag"]!.status = "satisfied";
    run.steps["assess"]!.status = "produced_result";
    return run;
  }

  test("the route is arm 1 and the loop is arm 2, then the declared terminal arm", () => {
    // arm 1 — route
    const r1 = reduceChain({ chain, runState: gatePending(), evidence: partialEv(), channel: noChan, now: nowIso() });
    expect(r1.newRunState.partial_route_taken).toEqual(["assess"]);
    expect(r1.newRunState.steps["rework"]!.status).toBe("ready");
    expect(r1.newRunState.steps["diag"]!.remediation_loops).toBe(0);
    expect(r1.newRunState.status).not.toBe("escalated");

    // arm 2 — the route is spent, so the loop consumes its declared budget
    const r2 = reduceChain({
      chain,
      runState: gatePending({ ...r1.newRunState, pending_route_by_gate: {} }),
      evidence: partialEv([ev("rework", "topology.map", "rework done")]),
      channel: noChan,
      now: nowIso(),
    });
    expect(r2.newRunState.steps["diag"]!.remediation_loops).toBe(1);
    expect(r2.newRunState.steps["diag"]!.status).toBe("ready");
    expect(r2.newRunState.status).not.toBe("escalated");

    // arm 3 — budget spent → authored terminal arm, never an invented PASS
    const r3 = reduceChain({
      chain,
      runState: gatePending(r2.newRunState),
      evidence: partialEv([ev("rework", "topology.map", "rework done")]),
      channel: noChan,
      now: nowIso(),
    });
    expect(r3.newRunState.steps["diag"]!.remediation_loops).toBe(1);
    expect(r3.newRunState.status).toBe("escalated");
    expect(r3.newRunState.exhaustion_disposition).toBe("escalate");
  });
});

/** The same chain with one step's declared satisfaction kinds overridden. */
function declareKinds(stepId: string, kinds: string[] | undefined): ResolvedChain {
  const base = seedChain();
  return {
    ...base,
    topology: base.topology.map((s) =>
      s.step_id === stepId
        ? {
            ...s,
            result_requirements: kinds
              ? { evidence_required: true, evidence_kinds: kinds }
              : { evidence_required: false },
          }
        : s,
    ),
  };
}

// ---------------------------------------------------------------------------
// 4. No policy left in the reducer, and SRE behaviour unchanged
// ---------------------------------------------------------------------------

describe("the reducer carries no chain policy", () => {
  const reducerSource = readFileSync(join(import.meta.dir, "..", "src", "chain", "reducer.ts"), "utf-8");

  test("no satisfyOn table and no MAX_REMEDIATION_LOOPS constant remain", () => {
    expect(reducerSource).not.toMatch(/satisfyOn/);
    expect(reducerSource).not.toMatch(/MAX_REMEDIATION_LOOPS/);
  });

  /**
   * These two cases must DISCRIMINATE against the pre-fix reducer. The old
   * reducer carried a satisfaction table that hard-coded `explorer →
   * topology.map` (and `diagnostician → diagnostician.report`). Any assertion
   * phrased in those old pairs passes against BOTH reducers and proves nothing.
   * So each case overrides the declaration to a kind the old table did NOT
   * contain: the new reducer must satisfy on the DECLARED kind and must reject
   * the old table's kind.
   */
  test("a DECLARED kind that the old table did not have satisfies the step", () => {
    const chain = declareKinds("explorer", ["observability.snapshot"]);
    const run = initialRunState(chain, "run-s");
    run.steps["coordinator-entry"]!.status = "satisfied";
    run.steps["explorer"]!.status = "produced_result";
    const { newRunState } = reduceChain({
      chain,
      runState: run,
      evidence: project([ev("explorer", "observability.snapshot")]),
      channel: noChan,
      now: nowIso(),
    });
    expect(newRunState.steps["explorer"]!.status).toBe("satisfied");
  });

  test("the OLD table's kind no longer satisfies a step that declares something else", () => {
    const chain = declareKinds("explorer", ["observability.snapshot"]);
    const run = initialRunState(chain, "run-s2");
    run.steps["coordinator-entry"]!.status = "satisfied";
    run.steps["explorer"]!.status = "produced_result";
    // topology.map is exactly what the removed table declared for explorer.
    const { newRunState } = reduceChain({
      chain,
      runState: run,
      evidence: project([ev("explorer", "topology.map")]),
      channel: noChan,
      now: nowIso(),
    });
    expect(newRunState.steps["explorer"]!.status).toBe("produced_result");
  });

  test("no declaration at all means the class default, never a per-step table", () => {
    // step class "step" has no class default → any evidence satisfies nothing
    const chain = declareKinds("diagnostician", undefined);
    const run = initialRunState(chain, "run-s3");
    run.steps["explorer"]!.status = "satisfied";
    run.steps["observability"]!.status = "satisfied";
    run.steps["diagnostician"]!.status = "produced_result";
    const { newRunState } = reduceChain({
      chain,
      runState: run,
      evidence: project([ev("diagnostician", "diagnostician.report")]),
      channel: noChan,
      now: nowIso(),
    });
    // satisfactionKinds() returns null for an undeclared non-class step → any
    // produced evidence satisfies. The point of this case is that the decision
    // comes from the DECLARATION (absent), not from a reducer-side table: the
    // same evidence is accepted here and rejected when "sre_exec.result" is
    // declared instead.
    expect(newRunState.steps["diagnostician"]!.status).toBe("satisfied");
    const declared = declareKinds("diagnostician", ["sre_exec.result"]);
    const run2 = initialRunState(declared, "run-s4");
    run2.steps["explorer"]!.status = "satisfied";
    run2.steps["observability"]!.status = "satisfied";
    run2.steps["diagnostician"]!.status = "produced_result";
    const rejected = reduceChain({
      chain: declared,
      runState: run2,
      evidence: project([ev("diagnostician", "diagnostician.report")]),
      channel: noChan,
      now: nowIso(),
    });
    expect(rejected.newRunState.steps["diagnostician"]!.status).toBe("produced_result");
  });

  test("the SRE chain declares the same verdict vocabulary it routes (parity harness covers byte equality)", () => {
    const chain = seedChain();
    const gate = chain.topology.find((s) => s.step_id === "reviewer")!;
    expect(gate.routes?.map((r) => r.verdict)).toEqual(["pass", "fail"]);
    expect(gate.remediation).toMatchObject({ back_to: "diagnostician", max_iterations: 2, modes: ["resume", "fresh"], on_exhausted: "escalate" });
    for (const step of chain.topology) {
      expect(step.result_requirements?.evidence_kinds?.length).toBeGreaterThan(0);
    }
  });
});
