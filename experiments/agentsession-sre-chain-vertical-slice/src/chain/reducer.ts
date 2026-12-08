/**
 * Pure reducer per spec §10.
 *
 *   reduceChain(chain, runState, evidenceProjection, channelProjection, now)
 *     -> { newRunState, intents, logs }
 *
 * Hard invariants:
 *   - No IO, no session creation, no bd mutation, no message posting.
 *   - Idempotent scheduler intents (host-supplied idempotency_key).
 *   - agent_end != step satisfied — satisfaction requires validated evidence.
 *   - Advisor parallelism is reducer-driven (both advisors become ready together
 *     as soon as coordinator-entry is satisfied).
 *   - Exhaustion → escalation, never an invented PASS.
 *
 * What the reducer READS from the chain definition (ADR-010 §6, §7):
 *   - `result_requirements.evidence_kinds` decides which evidence satisfies a
 *     step. There is no per-chain satisfaction table in this module: a chain
 *     that wants step X satisfied by kind K declares it.
 *   - the gate's `routes` decide where a verdict goes, including `partial`.
 *   - the gate's `remediation` declares the bound, the per-attempt re-entry
 *     mode (resume | fresh) and the terminal arm. The reducer never owns a cap.
 *
 * The reducer DECIDES; it never acts. A gate cannot control its own
 * termination: the verdict is evidence, the routing is this module's decision.
 */

import type {
  AuthoritativeInputs,
  ChainStep,
  ReduceOutput,
  ResolvedChain,
  RunState,
  RuntimeFact,
  SchedulerIntent,
  StepExecutionState,
} from "./types.ts";
import {
  DEFAULT_ON_EXHAUSTED,
  DEFAULT_REMEDIATION_MODES,
  remediationModeAt,
  satisfactionKinds,
} from "../chain-contracts/chain-source.ts";
import { idempotencyKey, participantId, nowIso } from "../util/ids.ts";

/** Deep-clone via structuredClone (Bun + Node ≥17). */
function clone<T>(v: T): T {
  return structuredClone(v);
}

function stepReady(step: ChainStep, run: RunState): boolean {
  return step.needs.every((needId) => run.steps[needId]?.status === "satisfied");
}

function emit(logs: RuntimeFact[], f: RuntimeFact): void {
  logs.push(f);
}

/** Verdict edges the gate authored for itself. */
function routeFor(step: ChainStep, verdict: "pass" | "partial" | "fail" | "escalate") {
  return step.routes?.find((r) => r.gate === step.step_id && r.verdict === verdict);
}

/** The gate that declares the remediation loop re-entering `stepId`, if any. */
function remediationGateFor(chain: ResolvedChain, stepId: string): ChainStep | undefined {
  return chain.topology.find((s) => s.remediation?.back_to === stepId);
}

/**
 * Which evidence satisfies this step? Declared kinds win; a chain that
 * declares nothing falls back to the class default and finally to "any
 * evidence this step produced".
 */
function stepSatisfiedByEvidence(
  step: ChainStep,
  evidence: AuthoritativeInputs["evidence"],
): boolean {
  const produced = evidence.by_step[step.step_id] ?? [];
  if (produced.length === 0) return false;
  const kinds = satisfactionKinds(step);
  if (kinds === null) return true;
  return produced.some((e) => kinds.includes(e.kind));
}

export function reduceChain(input: AuthoritativeInputs): ReduceOutput {
  const { chain, evidence, channel, now } = input;
  const newRunState: RunState = clone(input.runState);
  const intents: SchedulerIntent[] = [];
  const logs: RuntimeFact[] = [];
  const processed = new Set(newRunState.processed_intent_keys);

  // Terminal short-circuits: once closed, no more intents.
  if (newRunState.status.startsWith("closed_")) {
    return { newRunState, intents, logs };
  }
  if (channel.system_done_seen && newRunState.status !== "initialized") {
    newRunState.status =
      newRunState.reviewer_verdict === "PASS"
        ? "closed_pass"
        : newRunState.exhaustion_disposition === "fail" || newRunState.reviewer_verdict === "FAIL"
          ? "closed_fail"
          : "closed_inconclusive";
    newRunState.last_reduce_at = now;
    emit(logs, {
      ts: now,
      chain_id: chain.chain_id,
      kind: "chain.close",
      detail: `system.done consumed; final status=${newRunState.status}`,
    });
    return { newRunState, intents, logs };
  }

  // 1) Coordinator entry-gate: satisfy after it produced its satisfaction evidence.
  const entry = newRunState.steps[chain.entry_step_id]!;
  const entryStep = chain.topology.find((s) => s.step_id === chain.entry_step_id);
  if (entry.status === "produced_result" && entryStep && stepSatisfiedByEvidence(entryStep, evidence)) {
    entry.status = "satisfied";
    entry.last_satisfied_at = now;
    emit(logs, factSatisfied(chain.chain_id, chain.entry_step_id, entryStep.role, now));
  }

  // 2) Every other step: satisfied when its DECLARED evidence kind lands.
  //    Entry and close have their own phases; the review gate is handled in 3.
  for (const step of chain.topology) {
    if (step.step_id === chain.entry_step_id) continue;
    if (step.step_id === chain.close_step_id) continue;
    const st = newRunState.steps[step.step_id];
    if (!st || st.status !== "produced_result") continue;
    if (stepSatisfiedByEvidence(step, evidence)) {
      st.status = "satisfied";
      st.last_satisfied_at = now;
      emit(logs, factSatisfied(chain.chain_id, step.step_id, step.role, now));
    }
  }

  // 3) Gate verdict routing, entirely from the authored declaration.
  const gateStepId = chain.reviewer_step_id;
  const gateStep = chain.topology.find((s) => s.step_id === gateStepId);
  const gateState = newRunState.steps[gateStepId];

  // A gate that followed an authored route HOLDS its routing until the route
  // target is satisfied. Without the hold the gate would be re-armed in the same
  // reduce as the target, both would dispatch concurrently, and the gate would
  // re-judge the already-routed evidence (its own stale verdict).
  const heldTarget = newRunState.pending_route_by_gate?.[gateStepId];
  const heldTargetState = heldTarget ? newRunState.steps[heldTarget] : undefined;
  if (heldTarget && newRunState.pending_route_by_gate && heldTargetState?.status === "satisfied") {
    delete newRunState.pending_route_by_gate[gateStepId];
    emit(logs, {
      ts: now,
      chain_id: chain.chain_id,
      kind: "coordinator.action",
      role: "runtime",
      step_id: gateStepId,
      detail: `route target ${heldTarget} satisfied — ${gateStepId} re-judges the new evidence`,
    });
  } else if (heldTarget && newRunState.pending_route_by_gate && heldTargetState?.status === "failed") {
    // The route target died, so the gate can never re-judge. The chain can
    // never advance either, so escalate now with the real cause rather than
    // leaving the whole run silently blocked behind a hold.
    delete newRunState.pending_route_by_gate[gateStepId];
    newRunState.status = "escalated";
    emit(logs, {
      ts: now,
      chain_id: chain.chain_id,
      kind: "escalation",
      role: "runtime",
      step_id: gateStepId,
      detail: `declared partial route target ${heldTarget} failed (${heldTargetState.last_error ?? "no reason recorded"}) — escalating`,
    });
  }
  const gateHeld = Boolean(newRunState.pending_route_by_gate?.[gateStepId]);

  if (gateStep && gateState?.status === "satisfied" && !gateHeld) {
    const lastVerdictEv = (evidence.by_step[gateStepId] ?? [])
      .filter((e) => e.kind === "reviewer.verdict")
      .at(-1);
    if (lastVerdictEv) {
      const verdict = (lastVerdictEv.summary.match(/\b(PASS|PARTIAL|FAIL)\b/)?.[1] ?? "FAIL") as
        | "PASS"
        | "PARTIAL"
        | "FAIL";
      newRunState.reviewer_verdict = verdict;
      emit(logs, {
        ts: now,
        chain_id: chain.chain_id,
        kind: "reviewer.verdict",
        role: gateStep.role,
        step_id: gateStepId,
        detail: verdict,
      });

      const closeState = newRunState.steps[chain.close_step_id]!;
      const advanceClose = (): void => {
        if (closeState.status === "waiting") closeState.status = "ready";
      };
      /**
       * Move an authored route target to ready and put the gate on hold until
       * that target is satisfied. The hold is what makes the route edge a real
       * readiness edge: the gate is not a routing candidate while it is held
       * (see phase 5), so the two steps cannot dispatch concurrently.
       */
      const reenter = (target: string): boolean => {
        const t = newRunState.steps[target];
        if (!t) return false;
        t.status = "ready";
        t.attempts += 1;
        gateState.status = "waiting";
        gateState.attempts += 1;
        newRunState.pending_route_by_gate = {
          ...(newRunState.pending_route_by_gate ?? {}),
          [gateStepId]: target,
        };
        return true;
      };

      if (verdict === "PARTIAL") {
        const partialRoute = routeFor(gateStep, "partial");
        const taken = newRunState.partial_route_taken ?? [];
        if (partialRoute && !taken.includes(gateStepId)) {
          // Authored partial arm: hand off to the named step, once.
          if (reenter(partialRoute.target)) {
            newRunState.partial_route_taken = [...taken, gateStepId];
            emit(logs, {
              ts: now,
              chain_id: chain.chain_id,
              kind: "coordinator.action",
              role: "runtime",
              step_id: partialRoute.target,
              detail: `PARTIAL → declared partial route to ${partialRoute.target} (${gateStepId} holds until ${partialRoute.target} is satisfied)`,
            });
          }
        } else if (gateStep.remediation) {
          // Authored bounded remediation: bound, per-attempt mode, terminal arm.
          const backTo = gateStep.remediation.back_to;
          const target = newRunState.steps[backTo];
          const cap = gateStep.remediation.max_iterations;
          if (!target) {
            newRunState.status = "escalated";
            emit(logs, {
              ts: now,
              chain_id: chain.chain_id,
              kind: "escalation",
              role: "runtime",
              detail: `remediation back_to ${backTo} is not a step in this chain; escalating`,
            });
            advanceClose();
          } else if (target.remediation_loops < cap) {
            const mode = remediationModeAt(
              gateStep.remediation.modes ?? DEFAULT_REMEDIATION_MODES,
              target.remediation_loops + 1,
            );
            target.remediation_loops += 1;
            target.status = "ready";
            target.attempts += 1;
            // The gate must re-run after the re-entered step produces new evidence.
            gateState.status = "waiting";
            gateState.attempts += 1;
            emit(logs, {
              ts: now,
              chain_id: chain.chain_id,
              kind: "coordinator.action",
              role: "runtime",
              step_id: backTo,
              detail: `PARTIAL → remediation loop ${target.remediation_loops}/${cap} (${backTo} re-open, mode=${mode})`,
            });
          } else {
            // Budget spent: the authored terminal arm decides, never a PASS.
            const disposition = gateStep.remediation.on_exhausted ?? DEFAULT_ON_EXHAUSTED;
            newRunState.status = "escalated";
            newRunState.exhaustion_disposition = disposition;
            emit(logs, {
              ts: now,
              chain_id: chain.chain_id,
              kind: "escalation",
              role: "runtime",
              step_id: backTo,
              detail:
                disposition === "fail"
                  ? `remediation exhausted (${cap} loops, ${backTo}); on_exhausted=fail → coordinator will close fail`
                  : `remediation exhausted (${cap} loops, ${backTo}); coordinator will close inconclusive`,
            });
            advanceClose();
          }
        } else {
          // No declaration at all: no invented extra loops.
          newRunState.status = "escalated";
          emit(logs, {
            ts: now,
            chain_id: chain.chain_id,
            kind: "escalation",
            role: "runtime",
            detail: `PARTIAL with no declared partial route or remediation on ${gateStepId}; escalating`,
          });
          advanceClose();
        }
      } else if (verdict === "FAIL") {
        newRunState.status = "escalated";
        emit(logs, {
          ts: now,
          chain_id: chain.chain_id,
          kind: "escalation",
          role: "runtime",
          detail: "reviewer FAIL → coordinator will close inconclusive/fail",
        });
        const failRoute = routeFor(gateStep, "fail");
        if (failRoute && newRunState.steps[failRoute.target]) {
          const t = newRunState.steps[failRoute.target]!;
          if (t.status === "waiting") t.status = "ready";
        } else {
          advanceClose();
        }
      } else {
        // PASS → the authored pass route, or coordinator-close by default.
        const passRoute = routeFor(gateStep, "pass");
        const target = passRoute ? newRunState.steps[passRoute.target] : closeState;
        if (target && target.status === "waiting") target.status = "ready";
      }
    }
  }

  // 4) Coordinator-close: satisfied after it produces coordinator.decision.
  const close = newRunState.steps[chain.close_step_id]!;
  const closeStep = chain.topology.find((s) => s.step_id === chain.close_step_id);
  if (close.status === "produced_result" && closeStep && stepSatisfiedByEvidence(closeStep, evidence)) {
    close.status = "satisfied";
    close.last_satisfied_at = now;
    const verdict = newRunState.reviewer_verdict;
    newRunState.status =
      verdict === "PASS"
        ? "closed_pass"
        : verdict === "FAIL" || newRunState.exhaustion_disposition === "fail"
          ? "closed_fail"
          : "closed_inconclusive";
    newRunState.close_reason =
      verdict === "PASS" || verdict === "FAIL"
        ? `verdict=${verdict}`
        : `verdict=${verdict ?? "unknown"}; exhaustion=${newRunState.exhaustion_disposition ?? "escalate"}`;
    emit(logs, {
      ts: now,
      chain_id: chain.chain_id,
      kind: "chain.close",
      detail: `${newRunState.status} (${newRunState.close_reason})`,
    });
    newRunState.last_reduce_at = now;
    return { newRunState, intents, logs };
  }

  // 5) Readiness derivation: any waiting step whose needs are satisfied becomes
  //    ready — except a gate holding an authored route whose target has not
  //    produced satisfying evidence yet. Needs alone are not enough there.
  for (const step of chain.topology) {
    const st = newRunState.steps[step.step_id]!;
    if (st.status !== "waiting") continue;
    const holdTarget = newRunState.pending_route_by_gate?.[step.step_id];
    if (holdTarget && newRunState.steps[holdTarget]?.status !== "satisfied") continue;
    if (stepReady(step, newRunState)) {
      st.status = "ready";
      emit(logs, {
        ts: now,
        chain_id: chain.chain_id,
        kind: "step.ready",
        role: step.role,
        step_id: step.step_id,
        detail: "dependencies satisfied",
      });
    }
  }

  // 6) Intents for every ready step (idempotency-keyed). A step whose declared
  //    remediation arm says `resume` gets a resume intent; `fresh` gets a
  //    dispatch (new execution_id, same participant_id).
  for (const step of chain.topology) {
    const st = newRunState.steps[step.step_id]!;
    if (st.status !== "ready") continue;
    const intent = mkIntent(chain, step, st);
    if (!processed.has(intent.idempotency_key)) {
      intents.push(intent);
    }
  }

  newRunState.status = newRunState.status === "initialized" && anyRunning(newRunState) ? "running" : newRunState.status;
  if (newRunState.status === "initialized" && (entry.status === "ready" || entry.status === "dispatched")) {
    newRunState.status = "running";
  }
  newRunState.last_reduce_at = now;
  return { newRunState, intents, logs };
}

function anyRunning(run: RunState): boolean {
  return Object.values(run.steps).some((s) => s.status === "dispatched" || s.status === "running");
}

/**
 * Re-entry mode for a remediation attempt, read from the declaring gate.
 * A step that has never looped dispatches normally.
 */
function intentMode(chain: ResolvedChain, stepId: string, st: StepExecutionState): "resume" | "fresh" {
  if (st.remediation_loops === 0) return "fresh";
  const gate = remediationGateFor(chain, stepId);
  if (!gate?.remediation) return "fresh";
  return remediationModeAt(gate.remediation.modes ?? DEFAULT_REMEDIATION_MODES, st.remediation_loops);
}

function mkIntent(chain: ResolvedChain, step: ChainStep, st: StepExecutionState): SchedulerIntent {
  const mode = intentMode(chain, step.step_id, st);
  const remediating = st.remediation_loops > 0;
  const kind: SchedulerIntent["kind"] = remediating && mode === "resume" ? "resume" : "dispatch";
  return {
    kind,
    participant_id: st.participant_id,
    step_id: step.step_id,
    attempt: st.attempts,
    idempotency_key: idempotencyKey(chain.chain_id, step.step_id, st.attempts, kind),
    reason: remediating ? `remediation loop ${st.remediation_loops} (${mode})` : "ready",
    ...(remediating ? { payload: { mode, verdict: "partial", loop: st.remediation_loops } } : {}),
  };
}

function factSatisfied(chainId: string, stepId: string, role: string, now: string): RuntimeFact {
  return {
    ts: now,
    chain_id: chainId,
    kind: "step.satisfied",
    role: role as RuntimeFact["role"],
    step_id: stepId,
    detail: `${stepId} satisfied`,
  };
}

/** Initial RunState builder — creates one StepExecutionState per topology step. */
export function initialRunState(chain: ResolvedChain, chainRunId: string): RunState {
  const steps: Record<string, StepExecutionState> = {};
  for (const s of chain.topology) {
    steps[s.step_id] = {
      step_id: s.step_id,
      participant_id: participantId(chain.chain_id, s.role),
      attempts: 1,
      status: s.step_id === chain.entry_step_id ? "ready" : "waiting",
      remediation_loops: 0,
    };
  }
  return {
    chain_run_id: chainRunId,
    chain_id: chain.chain_id,
    status: "initialized",
    steps,
    last_reduce_at: nowIso(),
    processed_intent_keys: [],
  };
}
