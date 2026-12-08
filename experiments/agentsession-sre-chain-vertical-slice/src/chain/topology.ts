/**
 * Fixed SRE triage topology per spec §3.
 *
 *   coordinator (entry) → [explorer + observability-analyst] → diagnostician → reviewer → coordinator (close)
 *
 * The reviewer verdict routes (authored here, mirrored by data/sre-team.chain.json):
 *   PASS      → coordinator-close
 *   FAIL      → coordinator-close
 *   PARTIAL   → declared remediation loop: back_to diagnostician,
 *               max_iterations 2, modes [resume, fresh], on_exhausted escalate
 *               (ADR-010 §6 default: attempt 1 resumes the same Pi session,
 *               attempt 2 dispatches a new execution of the same participant)
 *
 * The chain declares no `partial` route: this chain routes PARTIAL through
 * bounded remediation, which is one of the two legal authorings (§6). A chain
 * that wants an unbounded handoff authors `{verdict:"partial", target:<step>}`
 * instead, and the reducer follows it.
 *
 * The chain states the ADR-010 §6 default policy explicitly. The scheduler
 * routes `resume` as an active arm: a resume attempt reopens the persisted Pi
 * session file of the previous attempt (run_state `last_pi_session_file`), so
 * the declaration is honoured without a data workaround. A resume intent with
 * no persisted session fails closed with that reason instead of stalling.
 *
 * Coordinator appears TWICE conceptually (entry gate + close gate) but as one
 * logical participant with one step_id — its "phase" is derived from run state.
 */

import type { ChainStep, ParticipantRole, ResolvedChain } from "./types.ts";
import { nowIso, shortId } from "../util/ids.ts";

const DEFAULT_MODEL = "commandcode/deepseek/deepseek-v4-flash";
const DEFAULT_FALLBACK = "opencode-go/deepseek-v4-flash";

type StepDef = {
  step_id: string;
  role: ParticipantRole;
  class: ChainStep["class"];
  needs: string[];
  routes?: NonNullable<ChainStep["routes"]>;
  remediation?: NonNullable<ChainStep["remediation"]>;
  result_requirements: NonNullable<ChainStep["result_requirements"]>;
};

const STEP_DEFS: StepDef[] = [
  {
    step_id: "coordinator-entry",
    role: "chain-coordinator",
    class: "coordinator",
    needs: [],
    result_requirements: { evidence_required: true, evidence_kinds: ["coordinator.decision"] },
  },
  {
    step_id: "explorer",
    role: "explorer",
    class: "advisor",
    needs: ["coordinator-entry"],
    result_requirements: { evidence_required: true, evidence_kinds: ["topology.map"] },
  },
  {
    step_id: "observability",
    role: "observability-analyst",
    class: "advisor",
    needs: ["coordinator-entry"],
    result_requirements: { evidence_required: true, evidence_kinds: ["observability.snapshot"] },
  },
  {
    step_id: "diagnostician",
    role: "sre-diagnostician",
    class: "step",
    needs: ["explorer", "observability"],
    result_requirements: { evidence_required: true, evidence_kinds: ["diagnostician.report"] },
  },
  {
    step_id: "reviewer",
    role: "reviewer",
    class: "gate",
    needs: ["diagnostician"],
    routes: [
      { gate: "reviewer", verdict: "pass", target: "coordinator-close" },
      { gate: "reviewer", verdict: "fail", target: "coordinator-close" },
    ],
    remediation: { back_to: "diagnostician", max_iterations: 2, modes: ["resume", "fresh"], on_exhausted: "escalate" },
    result_requirements: { evidence_required: true, evidence_kinds: ["reviewer.verdict"] },
  },
  {
    step_id: "coordinator-close",
    role: "chain-coordinator",
    class: "coordinator",
    needs: ["reviewer"],
    result_requirements: { evidence_required: true, evidence_kinds: ["coordinator.decision"] },
  },
];

export function buildFixedSreTopology(): ChainStep[] {
  return STEP_DEFS.map((s) => ({
    ...s,
    model: DEFAULT_MODEL,
    fallback_model: DEFAULT_FALLBACK,
  }));
}

export function newResolvedChain(args: {
  chain_id?: string;
  root_bead_id: string;
  fingerprint: ResolvedChain["fingerprint"];
}): ResolvedChain {
  const chain_id = args.chain_id ?? shortId("chain-sre");
  const topology = buildFixedSreTopology();
  return {
    chain_id,
    root_bead_id: args.root_bead_id,
    topology,
    entry_step_id: "coordinator-entry",
    close_step_id: "coordinator-close",
    reviewer_step_id: "reviewer",
    diagnostician_step_id: "diagnostician",
    created_at: nowIso(),
    fingerprint: args.fingerprint,
  };
}

export function stepById(chain: ResolvedChain, stepId: string): ChainStep {
  const s = chain.topology.find((x) => x.step_id === stepId);
  if (!s) throw new Error(`unknown step_id: ${stepId}`);
  return s;
}
