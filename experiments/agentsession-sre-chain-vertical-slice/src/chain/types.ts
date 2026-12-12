/**
 * Core type definitions for the vertical-slice.
 * Every persisted-state shape lives here so the reducer stays pure.
 */

import type { RemediationLoop, VerdictRoute } from "../chain-contracts/chain-source.ts";

/**
 * Role identity — used in system prompts, tool authority and channel authority.
 *
 * A role is the participant a step binds at materialization time (its specialist,
 * or its own step id for a deterministic executor), so the vocabulary belongs to
 * the CHAIN, not to this runtime. The five SRE names below are the values the SRE
 * chain uses; `(string & {})` admits any other chain's roles while keeping the
 * literal hints. A closed union here would force every second chain to rename its
 * participants to SRE ones — exactly the shape dependency ADR-010 §7 removes.
 */
export type ParticipantRole =
  | "chain-coordinator"
  | "explorer"
  | "observability-analyst"
  | "sre-diagnostician"
  | "reviewer"
  | (string & {});

/** Runtime class — determines gate/advisor/step/coordinator semantics. */
export type ParticipantClass = "coordinator" | "advisor" | "step" | "gate";

/**
 * Chain participant node (topology, frozen once resolved).
 *
 * `routes`, `remediation` and `result_requirements` are the AUTHORED
 * declarations that reach the runtime from the chain definition (ADR-010 §6,
 * §7). They are authored intent, never scheduler state: the reducer reads
 * them and never invents them. A chain that declares nothing keeps the
 * documented fallback in the reducer.
 */
export interface ChainStep {
  step_id: string;
  role: ParticipantRole;
  class: ParticipantClass;
  needs: string[]; // step_ids that must produce evidence first
  model: string; // provider/model-id
  fallback_model?: string;
  /** Authored verdict edges, declared on the gate step itself. */
  routes?: VerdictRoute[];
  /** Authored bounded remediation loop: cap, per-attempt modes, terminal arm. */
  remediation?: RemediationLoop;
  /** Authored satisfaction requirement: which evidence kind satisfies the step. */
  result_requirements?: {
    evidence_required: boolean;
    evidence_kinds?: string[];
    output_schema_ref?: string;
  };
}

/** ResolvedChain — immutable topology approved before run. */
export interface ResolvedChain {
  chain_id: string;
  root_bead_id: string;
  topology: ChainStep[];
  entry_step_id: string;
  close_step_id: string;
  reviewer_step_id: string;
  diagnostician_step_id: string;
  created_at: string; // ISO
  fingerprint: {
    pi_package: { name: string; version: string };
    beads_version: string;
    experiment_source_dir: string;
    experiment_source_dirty: boolean;
    experiment_commit?: string;
    baseline_specialists: Array<{ path: string; sha256: string }>;
  };
}

/** Beads mapping — chain_id + step_id → bd issue id.
 *
 * `chain_epic_id` is the ChainRun Epic materialized in the experiment's
 * sandbox beads DB. Every step bead is a NATIVE child of this Epic
 * (`bd q --parent`). Step-to-step readiness is expressed as real
 * `blocked-by` dep edges between step beads only — NOT between step and
 * Epic (that fake edge was what forced `bd close --force`).
 *
 * `external_root_bead_ref` is an opaque reference to the originating bead
 * in the real project's beads DB. Provenance only — never queried
 * cross-DB and never used as a blocking parent.
 *
 * `root_bead_id` is a legacy alias kept for reading older beads-map.json
 * files produced before the reconciliation pass. New code writes
 * `chain_epic_id`; readers may fall back to `root_bead_id`.
 */
export interface BeadsMap {
  chain_epic_id: string;
  step_bead_ids: Record<string, string>;
  external_root_bead_ref?: string;
  root_bead_id?: string;
}

/**
 * Diffstat of the target repository as `git diff --stat` reported it at one
 * step boundary. Naming the files is the point: a reviewer step can cite what
 * it reviewed instead of asserting that something changed.
 */
export interface GitDiffstat {
  /** Repo-relative paths git reported, in git's order. Rename arrows are kept. */
  files: string[];
  insertions: number;
  deletions: number;
}

/**
 * Read-only git observation of the target repository at one step boundary
 * (ADR-010 §5).
 *
 * Evidence, never authority: an observation may move progress and evidence, it
 * never decides a transition. The close arbiter stays real governance (checks
 * green plus a declared PASS). The reducer never reads this shape; it is
 * recorded by the host, persisted next to the step it describes, and handed to
 * the next step and to the terminal report.
 */
export interface GitObservation {
  head_sha: string;
  branch: string;
  /** `git status --porcelain=v2` reported at least one entry. */
  dirty: boolean;
  diffstat: GitDiffstat;
  /** When the host took the observation. Provenance, never a scheduling input. */
  observed_at: string;
}

/** Per-step execution attempt bookkeeping. */
export interface StepExecutionState {
  step_id: string;
  participant_id: string;
  attempts: number;
  status:
    | "waiting"
    | "ready"
    | "dispatched"
    | "running"
    | "produced_result"
    | "satisfied"
    | "failed"
    | "escalated";
  last_execution_id?: string;
  last_pi_session_id?: string;
  /**
   * Persisted Pi session file of the last attempt. A `resume` remediation arm
   * reopens this file so the attempt continues the same conversation instead of
   * starting a fresh one (ADR-010 §3: resume is storage-level truth).
   */
  last_pi_session_file?: string;
  last_error?: string;
  last_agent_end_at?: string; // ISO
  last_satisfied_at?: string;
  remediation_loops: number; // for reviewer PARTIAL → diagnostician
  /** Receipt id emitted by the provenance emitter (opt-in, slice 3). */
  last_provenance_receipt_id?: string;
  /**
   * Read-only observation taken when this step last settled (ADR-010 §5).
   * Absent when the step has not settled, or when the target tree was not
   * observable (not a git checkout, git unavailable, a call failed).
   */
  last_git_observation?: GitObservation;
}

/** Chain-level status. */
export type ChainStatus =
  | "initialized"
  | "running"
  | "blocked"
  | "escalated"
  | "closed_pass"
  | "closed_fail"
  | "closed_inconclusive";

/** Durable run state (persisted; input to reducer). */
export interface RunState {
  chain_run_id: string;
  chain_id: string;
  status: ChainStatus;
  steps: Record<string, StepExecutionState>;
  last_reduce_at: string; // ISO
  processed_intent_keys: string[]; // idempotency cache
  reviewer_verdict?: "PASS" | "PARTIAL" | "FAIL";
  close_reason?: string;
  /** Gate steps whose authored `partial` route has already been followed. */
  partial_route_taken?: string[];
  /**
   * Gate steps that have followed an authored route and are holding their own
   * routing until the named route target is satisfied. Maps gate step_id →
   * route target step_id. A held gate is never a routing candidate: it must
   * re-judge evidence produced by the target, never the evidence that routed.
   */
  pending_route_by_gate?: Record<string, string>;
  /** Terminal arm the authored remediation declaration names at exhaustion. */
  exhaustion_disposition?: "escalate" | "fail";
}

// ---------------------------------------------------------------------------
// Chain run task model (ADR-010 §2)
// ---------------------------------------------------------------------------

/**
 * One step's entry in the chain-run task's state document (`xtrm.chain.run`).
 *
 * This is the projection the reducer's `RunState` is folded into: it keeps the
 * task identity an operator needs to walk the tree (task, conversation, the
 * entry that last advanced the step) next to the scheduling counters the
 * reducer already owns. It deliberately carries no evidence bodies and no
 * transcript.
 */
export interface ChainStepDocument {
  status: StepExecutionState["status"];
  attempts: number;
  remediation_loops: number;
  last_execution_id: string | null;
  /** Task owning this step's conversation; null until the step is dispatched. */
  task_id: string | null;
  /** The step's own conversation; null until the step is dispatched. */
  conversation_id: string | null;
  /** Last fact entry in the chain-run conversation caused by this step. */
  last_entry_id: string | null;
}

/**
 * The chain document (ADR-010 §2): `xtrm.chain.run`, committed atomically with
 * the facts that caused each change. It is written twice per commit — onto the
 * chain-run task (live surface, retired when the task is terminal) and onto the
 * chain record (session scope, which outlives the task and answers the restart
 * read).
 */
export interface ChainDocument {
  status: ChainStatus;
  entry_step: string | null;
  steps: Record<string, ChainStepDocument>;
  reviewer_verdict: RunState["reviewer_verdict"] | null;
  close_reason: string | null;
}

/**
 * Task identity of one chain run. Stored on the durable chain record so a
 * restarted host adopts the same run task instead of creating a second one.
 */
export interface ChainRunTasks {
  run_task_id: string | null;
  run_conversation_id: string | null;
  /** Step id + attempt → the child task dispatched for it. */
  step_tasks: Record<string, { task_id: string; conversation_id: string; attempt: number }>;
}

/** One task-owned step conversation, as `scanConversations({ownerTaskId})` reports it. */
export interface StepConversationOwner {
  step_id: string;
  conversation_id: string;
  /** The step task that owns this conversation, from the conversation record. */
  task_id: string;
  owner_task_id: string;
  owner_conversation_id: string;
}

/** Evidence descriptor (pointer-first). */
export interface EvidenceEnvelope {
  evidence_id: string;
  chain_id: string;
  producer_participant_id: string;
  producer_role: ParticipantRole;
  step_id: string;
  execution_id: string;
  /**
   * Evidence kind, authored by the declaring chain
   * (`result_requirements.evidence_kinds`, ADR-010 §7).
   *
   * The chain contracts already treat a kind as an opaque authored string
   * (`chain-source.ts` ResultRequirementsSchema), and satisfaction is read from
   * the definition. A closed union here re-imposed the SRE vocabulary on every
   * chain at the runtime boundary, so the field is a string. Two kinds remain
   * meaningful to the frozen reducer: `reviewer.verdict` carries a gate's bare
   * PASS/PARTIAL/FAIL, and `coordinator.decision` is the coordinator class
   * default.
   */
  kind: string;
  summary: string; // one-line ≤300 chars
  schema_version: 1;
  body_ref: string; // relative path under evidence/
  created_at: string; // ISO
  scope_refs: string[];
}

/** Channel message envelope (spec §7). */
export type MessageKind =
  | "work.turn"
  | "work.finding"
  | "work.verdict"
  | "work.proposal"
  | "work.ack"
  | "control.attention_requested"
  | "control.escalation"
  | "system.continue"
  | "system.redirect"
  | "system.done"
  | "runtime.error"
  | "runtime.message_rejected";

export interface MessageAudience {
  visibility: "chain" | "private";
  action_targets: string[]; // participant_ids
  suggested_watchers?: string[];
  scope_refs?: string[];
  urgency?: "low" | "normal" | "high";
}

export interface MessageAuthor {
  participant_id: string;
  participant_role: ParticipantRole | "runtime" | "reviewer_policy";
  execution_id?: string;
}

export interface WorkRefs {
  author_issue_id?: string;
  target_issue_ids?: string[];
  relation_hints?: string[];
}

export interface MessageEnvelope {
  channel_id: string;
  id: number; // host-assigned, monotonic per channel
  author: MessageAuthor;
  kind: MessageKind;
  audience: MessageAudience;
  work_refs?: WorkRefs;
  body: Record<string, unknown>;
  evidence_refs?: string[];
  forensic_event_ids?: string[];
  created_at: string; // ISO
}

/** Per-participant cursor state (spec §7 read ≠ ack). */
export interface ParticipantCursor {
  participant_id: string;
  last_read_id: number;
  last_acked_id: number;
}

/** Scheduler intent (idempotent). */
export type SchedulerIntentKind =
  | "dispatch"
  | "resume"
  | "wait"
  | "escalate"
  | "terminalize";

export interface SchedulerIntent {
  kind: SchedulerIntentKind;
  participant_id: string;
  step_id: string;
  attempt: number;
  idempotency_key: string;
  reason?: string;
  payload?: Record<string, unknown>;
}

/** Snapshot the reducer consumes (built by projection, never persisted directly). */
export interface EvidenceProjection {
  by_step: Record<string, EvidenceEnvelope[]>;
  by_kind: Record<string, EvidenceEnvelope[]>;
}

export interface ChannelProjection {
  last_message_id: number;
  outstanding_verdict?: EvidenceEnvelope; // last reviewer verdict evidence
  escalation_pending: boolean;
  system_done_seen: boolean;
}

export interface AuthoritativeInputs {
  chain: ResolvedChain;
  runState: RunState;
  evidence: EvidenceProjection;
  channel: ChannelProjection;
  now: string;
}

export interface ReduceOutput {
  newRunState: RunState;
  intents: SchedulerIntent[];
  logs: ChainFact[];
}

/**
 * The chain-fact vocabulary (ADR-010 §4).
 *
 * A chain fact is what XTRM knows and Pi does not: the run was created, a step became
 * ready or was dispatched, an attempt settled, a verdict was recorded, a close was
 * decided, an incident opened. Per-step activity is NOT a chain fact: Pi's own entries
 * (`pi.user`, `pi.assistant`, `pi.tool-result`, `pi.compaction`) in the attempt's session
 * file are that record, and XTRM never reshapes, caps or renames them.
 *
 * The kind union is closed on purpose: a kind that is not in it cannot be stored, so the
 * second lossy vocabulary this replaced (an open `as any` kind the store could not name)
 * cannot return.
 */
/**
 * The closed vocabulary of chain facts: what XTRM knows and Pi does not (ADR-010 §4).
 *
 * A list, not only a type, because the boundary is enforced at runtime too:
 * tests/chain-fact-vocabulary.test.ts reads the fact kinds the bridges emit and holds them
 * to this list, so a `activation.*`-style second vocabulary cannot come back unnoticed.
 */
export const CHAIN_FACT_KINDS = [
  "chain.ready",
  "step.ready",
  "step.start",
  "step.done",
  "step.failed",
  "step.satisfied",
  "reviewer.verdict",
  "coordinator.action",
  "escalation",
  "message.rejected",
  "chain.close",
  "provenance.receipt",
  "provenance.receipt.failed",
  "report.log.written",
  "report.log.failed",
  "fact.warning",
  "sre-triage.bundle.written",
] as const;

export type ChainFactKind = (typeof CHAIN_FACT_KINDS)[number];

/** One chain fact: a standalone entry in the chain-run conversation (§2). */
export interface ChainFact {
  ts: string;
  chain_id: string;
  participant_id?: string;
  role?: ParticipantRole | "runtime";
  step_id?: string;
  kind: ChainFactKind;
  detail: string;
  meta?: Record<string, unknown>;
}

/**
 * The name the pure reducer and the scheduler use for the same chain facts.
 *
 * Both modules are frozen for this slice (ADR-002 §4 owns the reducer; the scheduler is
 * being merged on its own branch), so the alias keeps their imports compiling without a
 * second vocabulary. New code writes `ChainFact`; a storage shape named `RuntimeFact` no
 * longer exists.
 */
export type RuntimeFact = ChainFact;

/** Participant identity assembled by host (spec §5). */
export interface ParticipantIdentity {
  chain_id: string;
  step_id: string;
  step_bead_id: string;
  role: ParticipantRole;
  class: ParticipantClass;
  participant_id: string;
  execution_id: string;
  attempt: number;
  parent_execution_id?: string;
}

/** Design-inputs fingerprint (spec §18). */
export interface DesignInputsFingerprint {
  produced_at: string;
  target_repo_path: string;
  target_repo_commit?: string;
  target_repo_dirty?: boolean;
  root_bead_id: string;
  pi_package: { name: string; version: string; resolved_from: string };
  beads: { version: string };
  experiment: {
    source_dir: string;
    commit?: string;
    dirty?: boolean;
  };
  baseline_specialists: Array<{ path: string; sha256: string; size: number }>;
}
