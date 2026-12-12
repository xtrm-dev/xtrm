/**
 * Scheduler / effect executor per spec §10.
 *
 * Consumes SchedulerIntents produced by the pure reducer and executes every
 * ACTIVE kind: `dispatch` and `resume` run one activation, `terminalize` is
 * recorded. `resume` is a first-class arm, never a report: it reopens the Pi
 * session file the previous attempt persisted, so a declaration with the
 * documented default policy [resume, fresh] is honoured instead of stalling.
 * Idempotency keys are recorded in run_state.processed_intent_keys before
 * dispatch to prevent duplicate work on reducer re-runs.
 */

import type {
  AuthoritativeInputs,
  ChainDocument,
  ChainStep,
  GitObservation,
  ParticipantIdentity,
  ResolvedChain,
  RunState,
  RuntimeFact,
  SchedulerIntent,
  StepExecutionState,
} from "./types.ts";
import { piSessionDir, type Paths } from "./store.ts";
import {
  appendIntent,
  loadBeadsMap,
  loadRunState,
  readMessages,
} from "./store.ts";
import {
  commitChain,
  createChainExecutionEnv,
  dispatchStepTask,
  ensureChainRunTask,
  loadRunTaskRefs,
  type ChainStepSettlement,
  type ExecutionEnv,
} from "./durable.ts";
import { reduceChain } from "./reducer.ts";
import { describeGitObservation, observeGit } from "./git-observe.ts";
import { projectEvidence } from "../evidence/index.ts";
import { dispatchActivation, type DispatchArgs, type DispatchResult } from "../agents/bridge.ts";
import { runtimePost } from "../channels/index.ts";
import { executionId, nowIso, participantId } from "../util/ids.ts";
import { stepById } from "./topology.ts";
import { emitStepProvenanceReceipts } from "./provenance-receipts.ts";
import { chainEpicIdOf, closeBead, noteBead } from "../adapters/beads.ts";
import { readdirSync } from "node:fs";
import * as fsp from "node:fs/promises";
import * as pathmod from "node:path";
import { writeSreTriageBundle, terminalStateOf } from "./finalize.ts";

/**
 * Deterministic per-run evidence bundle written into the state-dir at
 * chain terminalization. Contract: sre-triage-runs.report-log.v1
 * (see ~/.xtrm/skills/default/sre-triage/SKILL.md "Persistent per-run
 * knowledge" section). Not committed — uncommitted patch pending
 * xtrm-pq1.3.
 */
async function writeReportLogJsonSafe(
  ctx: SchedulerContext,
  runState: RunState,
  terminalState: "closed" | "escalated" | "blocked",
): Promise<void> {
  try {
    // rundir = the directory that holds chain/, evidence/, channels/, forensics/…
    // paths.rundir may be undefined if the store shape changes; fall back to inference.
    const anyPaths: any = ctx.paths as any;
    const runDir: string =
      anyPaths.rundir ??
      anyPaths.runDir ??
      anyPaths.chainDir?.replace(/\/chain\/?$/, "") ??
      pathmod.dirname((anyPaths.chainDir ?? anyPaths.forensicsPath ?? ""));
    if (!runDir) return;
    const outPath = pathmod.join(runDir, "report-log.json");

    // Load evidence index (best-effort)
    let evidenceIds: string[] = [];
    let evidenceBySummary: Record<string, string> = {};
    try {
      const ev = pathmod.join(runDir, "evidence", "index.jsonl");
      const txt = await fsp.readFile(ev, "utf8");
      for (const line of txt.split(/\n/).filter(Boolean)) {
        try {
          const r = JSON.parse(line);
          if (r?.evidence_id) {
            evidenceIds.push(r.evidence_id);
            const head = typeof r.summary === "string" ? r.summary.slice(0, 240) : "";
            evidenceBySummary[r.evidence_id] = head;
          }
        } catch { /* skip bad line */ }
      }
    } catch { /* no evidence yet */ }

    // The target repo's head is read from the observations the settled steps
    // already committed (ADR-010 §5). The report is a rendering of state, not a
    // second git call: a terminal read that shells out again could disagree with
    // the evidence the run closed on.
    const observations = ctx.chain.topology
      .filter((s) => runState.steps[s.step_id]?.last_git_observation)
      .map((s) => ({ step_id: s.step_id, ...runState.steps[s.step_id]!.last_git_observation! }));
    const latest = observations.reduce<GitObservation | null>(
      (acc, o) => (acc === null || o.observed_at >= acc.observed_at ? o : acc),
      null,
    );
    // `null` here is intended, not a gap: it means no settled step ever observed
    // the tree (a run that settled nothing, or a target that is not a checkout).
    // The report states the evidence the run closed on; reporting a live HEAD
    // nobody observed would be a claim the run cannot support.
    const targetSha: string | null = latest?.head_sha ?? null;

    // Compose per-step summary from runState + resolved-chain topology
    const steps = ctx.chain.topology.map((s) => {
      const st = runState.steps[s.step_id] ?? ({} as any);
      return {
        step_id: s.step_id,
        role: s.role,
        class: s.class,
        needs: s.needs,
        model: (s as any).model,
        participant_id: `${ctx.chain.chain_id}::${s.step_id}`,
        execution_id: st.last_execution_id ?? null,
        pi_session_id: st.last_pi_session_id ?? null,
        attempts: st.attempts ?? 0,
        remediation_loops: st.remediation_loops ?? 0,
        status: st.status ?? "unknown",
        last_error: st.last_error ?? null,
        last_agent_end_at: st.last_agent_end_at ?? null,
        // One observation per settled step; null when the step never settled or
        // the tree was not observable at that boundary (ADR-010 §5).
        git_observation: st.last_git_observation ?? null,
      };
    });

    const bundle = {
      schema_version: "sre-triage-runs.report-log.v1",
      chain_run_id: runState.chain_run_id ?? (runState as any).chainRunId,
      chain_id: ctx.chain.chain_id,
      chain_epic_id: (runState as any).chain_epic_id ?? null,
      target_repo: ctx.targetRepo,
      target_repo_sha: targetSha,
      terminal_state: terminalState,
      reviewer_verdict: (runState as any).reviewer_verdict ?? null,
      started_at: (runState as any).started_at ?? null,
      ended_at: nowIso(),
      specialist_json_mode: (ctx.chain as any).fingerprint?.specialist_json_mode ?? null,
      baseline_specialists: (ctx.chain as any).fingerprint?.baseline_specialists ?? [],
      steps,
      evidence_index: evidenceIds,
      evidence_summaries: evidenceBySummary,
      git_observations: observations,
      notes: "Deterministic evidence bundle emitted by scheduler at terminalization. See sre-triage SKILL 'Persistent per-run knowledge' section for how the coordinator copies this into <target>/.xtrm/skills/infra/service-knowledge/services/sre-triage-runs/runs/<UTC>-<chain_run_id>/report-log.json alongside its hand-written report.md.",
    };

    await fsp.writeFile(outPath, JSON.stringify(bundle, null, 2) + "\n", "utf8");
    ctx.onFact({
      ts: nowIso(),
      chain_id: ctx.chain.chain_id,
      role: "runtime",
      kind: "report.log.written",
      detail: `report-log.json (${terminalState}) at ${outPath}  steps=${steps.length}  evidence=${evidenceIds.length}`,
    } as any);
  } catch (e: any) {
    ctx.onFact({
      ts: nowIso(),
      chain_id: ctx.chain.chain_id,
      role: "runtime",
      kind: "report.log.failed",
      detail: `report-log.json write failed: ${e?.message ?? e}`,
    } as any);
  }
}


export interface SchedulerContext {
  paths: Paths;
  chain: ResolvedChain;
  channelId: string;
  targetRepo: string;
  onFact: (fact: RuntimeFact) => void;
  maxIterations?: number; // safety cap
  /**
   * Activation executor. Defaults to the real Pi AgentSession bridge; a test
   * supplies a stub so the whole scheduler loop can be exercised without
   * spawning a model.
   */
  dispatch?: (args: DispatchArgs) => Promise<DispatchResult>;
  /**
   * Reducer. Defaults to the pure `reduceChain`; a test supplies a wrapper so
   * the loop's own failure branches can be exercised (the current reducer never
   * emits an intent kind the scheduler cannot handle).
   */
  reduce?: typeof reduceChain;
}

/**
 * Which intents the executor runs. Every kind that means "do the work now" is
 * active; nothing the reducer emits is silently dropped. A kind a future
 * reducer adds must be handled here explicitly, otherwise this split function
 * is where it goes missing — silently, as `resume` did.
 */
export const ACTIVE_INTENT_KINDS = ["dispatch", "resume"] as const;

/**
 * Declarative kinds: the reducer states a condition, the scheduler records it
 * and keeps going. They are journalled, never executed.
 */
export const DECLARATIVE_INTENT_KINDS = ["wait", "escalate"] as const;

export interface RoutedIntents {
  active: SchedulerIntent[];
  terminal: SchedulerIntent[];
  declarative: SchedulerIntent[];
  unhandled: SchedulerIntent[];
}

export function routeIntents(intents: SchedulerIntent[]): RoutedIntents {
  const active: SchedulerIntent[] = [];
  const terminal: SchedulerIntent[] = [];
  const declarative: SchedulerIntent[] = [];
  const unhandled: SchedulerIntent[] = [];
  for (const i of intents) {
    if (i.kind === "dispatch" || i.kind === "resume") active.push(i);
    else if (i.kind === "terminalize") terminal.push(i);
    else if (i.kind === "wait" || i.kind === "escalate") declarative.push(i);
    else unhandled.push(i);
  }
  return { active, terminal, declarative, unhandled };
}

/**
 * Precondition for a `resume` intent: the previous attempt must have persisted
 * a Pi session file. Returns the reason to fail closed when it did not, so a
 * declaration that asks to resume is never silently downgraded to a fresh
 * session and never loops to maxIterations.
 *
 * Resume resolves through the recorded file and nothing else (XTRM-1294). The
 * record is the anchor: a directory scan could resurrect a conversation the
 * attempt did not mean to continue, and the directory exists either way. What
 * the failure DOES have to say is why, because a step can reach this branch for
 * three very different reasons and only one of them is an operator concern:
 *
 *   - the attempt wrote transcripts but has no recorded file, which is what a
 *     run created before the bridge began recording looks like (an upgrade
 *     boundary, not a defect);
 *   - the attempt wrote nothing at all, which is a real gap in the attempt;
 *   - the directory could not be read, which is neither: the transcript state
 *     is unknown and the path is what needs repairing.
 */
export function resumePrecondition(
  intent: SchedulerIntent,
  persistedRun: RunState,
  paths?: Paths,
): { ok: true; sessionFile: string } | { ok: false; reason: string } {
  if (intent.kind !== "resume") return { ok: false, reason: "not a resume intent" };
  const step = persistedRun.steps[intent.step_id];
  const file = step?.last_pi_session_file;
  if (file) return { ok: true, sessionFile: file };
  return {
    ok: false,
    reason:
      "resume intent has no recorded Pi session file" +
      describeUnrecordedAttempt(intent, step, paths) +
      " — the declaration cannot be honoured; failing closed",
  };
}

/**
 * The part of the resume failure that tells an operator which case they are in.
 * Names the attempt, the attempt's own transcript directory, and what is in it.
 * Silent when there is no directory to name, so the reason never asserts a
 * location it did not check.
 */
function describeUnrecordedAttempt(
  intent: SchedulerIntent,
  step: StepExecutionState | undefined,
  paths: Paths | undefined,
): string {
  // The reason is machine-actionable as well as readable: step, attempt and the
  // directory that was derived, so an operator can inspect it or resume by hand.
  const where = ` for step ${intent.step_id} attempt ${step?.attempts ?? intent.attempt}`;
  const execId = step?.last_execution_id;
  if (!paths || !execId) return where;
  const dir = piSessionDir(paths, execId);
  const scan = scanTranscriptDir(dir);
  if (scan.kind === "unreadable") {
    // An unreadable directory is not an empty one. Reporting it as a gap would
    // tell the operator the attempt wrote nothing while a transcript may be
    // sitting there; name the read failure and let it stay its own case.
    return `${where}: could not read ${dir} (${scan.code}), so the transcript state is unknown`;
  }
  const transcripts = scan.transcripts;
  if (transcripts > 1) {
    return (
      `${where}: ${transcripts} transcripts exist in ${dir} while none was recorded,` +
      " which is a defect — one attempt owns one session"
    );
  }
  if (transcripts === 1) {
    // Execution ids are injective since XTRM-1295, and a directory this build
    // writes always carries an escape, so it cannot be a legacy id's directory.
    // Ownership is still not inferred from the name: the recorded file is the
    // only resume anchor (XTRM-1294).
    return (
      `${where}: a transcript exists in ${dir} but none was recorded for this attempt,` +
      " which is the state of a run created before session files were recorded" +
      " (XTRM-1291, merged as 24df5e1a1); resume it only from a recorded file"
    );
  }
  return `${where}: no transcript exists in ${dir}`;
}

/**
 * What a transcript directory scan found: a `.jsonl` count, or the error code
 * that stopped the read. The directory may hold sidecars; only `.jsonl` files
 * can be opened as a session.
 */
type TranscriptScan = { kind: "counted"; transcripts: number } | { kind: "unreadable"; code: string };

/**
 * Count the session files an attempt left in its directory, or report that the
 * directory could not be read. Only ENOENT means "the attempt wrote nothing";
 * EACCES, ENOTDIR and the rest are their own case, because folding them into an
 * empty directory would report the attempt-gap diagnosis for a broken path.
 */
function scanTranscriptDir(dir: string): TranscriptScan {
  try {
    // `.jsonl` is pi's own session-file predicate (session-manager.js filters on
    // the same suffix), so this counts exactly what a resume could open and
    // ignores any sidecar a live attempt leaves next to its session.
    return { kind: "counted", transcripts: readdirSync(dir).filter((name) => name.endsWith(".jsonl")).length };
  } catch (err) {
    const raw = typeof err === "object" && err !== null && "code" in err ? (err as { code: unknown }).code : undefined;
    const code = typeof raw === "string" ? raw : "unknown error";
    if (code === "ENOENT") return { kind: "counted", transcripts: 0 };
    return { kind: "unreadable", code };
  }
}

export function makeIdentity(chain: ResolvedChain, step: ChainStep, st: StepExecutionState): ParticipantIdentity {
  const pid = participantId(chain.chain_id, step.role);
  const attempt = st.attempts;
  const exec = executionId(pid, attempt);
  return {
    chain_id: chain.chain_id,
    step_id: step.step_id,
    step_bead_id: "", // filled by caller when a bead map is provided
    role: step.role,
    class: step.class,
    participant_id: pid,
    execution_id: exec,
    attempt,
  };
}

function assignmentPrompt(args: {
  chain: ResolvedChain;
  step: ChainStep;
  identity: ParticipantIdentity;
  incidentBrief: string;
  upstreamEvidence: Array<{ role: string; evidence_id: string; kind: string; summary: string }>;
  /**
   * Read-only observations earlier settled steps recorded (ADR-010 §5). Handed
   * over as evidence so a reviewer can cite the tree it reviewed and a fixer can
   * see what the previous attempt actually changed. Never a transition input.
   */
  gitObservations?: Array<{ step_id: string; observation: GitObservation }>;
}): string {
  const upstream = args.upstreamEvidence.length
    ? args.upstreamEvidence
        .map((e) => `- from ${e.role}: evidence_id=${e.evidence_id} kind=${e.kind} summary=${JSON.stringify(e.summary)}`)
        .join("\n")
    : "(none — you are the entry participant)";
  const observations = (args.gitObservations ?? []).length
    ? (args.gitObservations ?? [])
        .map((o) => `- from ${o.step_id}: ${describeGitObservation(o.observation)}`)
        .join("\n")
    : "(none recorded yet)";
  return [
    "## Assignment",
    `chain_id: ${args.chain.chain_id}`,
    `step_id: ${args.step.step_id}`,
    `role: ${args.step.role}`,
    `class: ${args.step.class}`,
    `participant_id: ${args.identity.participant_id}`,
    `execution_id: ${args.identity.execution_id}`,
    `attempt: ${args.identity.attempt}`,
    "",
    "## Incident brief (from operator, verbatim)",
    args.incidentBrief.trim() || "(empty — this is an ambient triage; treat as bare launch)",
    "",
    "## Upstream evidence pointers (dereference via evidence_get when needed)",
    upstream,
    "",
    "## Upstream git observations (read-only; evidence, never a transition authority)",
    observations,
    "",
    "## What you MUST do (exit criteria) — HARD REQUIREMENTS",
    ...(function () {
      // Concrete downstream targets from topology so the model does not have to guess.
      const downstream = args.chain.topology
        .filter((s) => s.needs.includes(args.step.step_id))
        .map((s) => `${args.chain.chain_id}::${s.step_id}`);
      const kindByStep: Record<string, string> = {
        "coordinator-entry": "coordinator.decision",
        "explorer": "topology.map",
        "observability": "observability.snapshot",
        "diagnostician": "diagnostician.report",
        "reviewer": "reviewer.verdict",
        "coordinator-close": "coordinator.decision",
      };
      const expectedKind = kindByStep[args.step.step_id] ?? "step.result";
      const targets = downstream.length ? downstream : [`${args.chain.chain_id}::coordinator-close`];
      const targetsJson = JSON.stringify(targets);

      // Reviewer step has a very specific exit contract per roles/reviewer.md:
      //   evidence.summary MUST contain the bare word PASS | PARTIAL | FAIL,
      //   and the work.turn kind is "work.verdict" (only the reviewer may emit it).
      //   On PASS/FAIL the message targets chain-coordinator; on PARTIAL it targets sre-diagnostician.
      if (args.step.step_id === "reviewer") {
        return [
          "You are the reviewer gate. Follow the reviewer role's checks in the system prompt.",
          "",
          "Before you call agent_end you MUST perform BOTH of these tool calls, in order:",
          "",
          "1. Call the `evidence_publish` tool exactly once with:",
          "   - kind = \"reviewer.verdict\"",
          "   - summary = the bare word \"PASS\" (or \"PARTIAL: <one-line reason>\" or \"FAIL: <one-line reason>\").",
          "     The reducer routes chain progression on this bare word — you MUST include exactly one of PASS, PARTIAL, or FAIL as a whole word in the summary.",
          "   - body = { verdict, checks_run, checks_failed, gaps_for_remediation, rationale }  (see reviewer role prompt).",
          "   The tool RETURNS an evidence_id — remember it. Do not fabricate evidence_ids.",
          "",
          "2. Call the `channel_post` tool exactly once with:",
          `   - kind = "work.verdict"   (only the reviewer may emit this kind — do NOT use "work.turn")`,
          `   - action_targets = ["${args.chain.chain_id}::coordinator-close"]   (on PASS or FAIL — chain will close via the close-coordinator step; on PARTIAL use ["${args.chain.chain_id}::diagnostician"])`,
          "   - evidence_refs = [<the evidence_id returned in step 1>]",
          "   - body.summary = one-line rationale for the verdict",
          "",
          "3. Then call agent_end. Do not respond in plain text alone — the reducer only advances on the evidence in step 1.",
        ];
      }

      // coordinator-close step: closes the chain, emits its own coordinator.decision + system.done.
      if (args.step.step_id === "coordinator-close") {
        return [
          "You are the coordinator's CLOSE turn. Read the reviewer.verdict evidence and every advisor evidence in this ChainRun.",
          "",
          "Before you call agent_end you MUST perform these tool calls, in order:",
          "",
          "1. Call the `evidence_publish` tool exactly once with:",
          "   - kind = \"coordinator.decision\"",
          "   - body = { phase: \"close\", outcome, chosen_verdict, ranked_findings, recommended_actions_read_only }",
          "   - summary = one-line close statement",
          "",
          `2. Call the \`channel_post\` tool exactly once with kind = "system.done", action_targets = [], visibility = "chain", body.summary = one-line closing statement. This is the signal the reducer needs to terminalize the chain.`,
          "",
          "3. Then call agent_end. If you skip step 2 the runtime will not close the chain.",
        ];
      }

      return [
        "Before you call agent_end you MUST perform BOTH of these two tool calls, in order:",
        "",
        "1. Call the `evidence_publish` tool exactly once with kind=\"" + expectedKind + "\".",
        "   The tool RETURNS an evidence_id — remember it. Do not fabricate evidence_ids.",
        "   Body must be a JSON object summarising your work (fields per your role's usual shape).",
        "",
        "2. Call the `channel_post` tool exactly once with:",
        "   - kind = \"work.turn\"",
        `   - action_targets = ${targetsJson}   (EXACTLY these participant_ids, in this order — do not substitute step_ids you invented)`,
        "   - evidence_refs = [<the evidence_id returned in step 1>]",
        "   - body.summary = a one-paragraph handoff",
        "",
        "3. Then call agent_end. agent_end alone does NOT satisfy your step.",
        "   If you skip steps 1 or 2, the reducer will escalate the chain as blocked and your work is discarded.",
      ];
    })(),
  ].flat().join("\n");
}

async function upstreamEvidenceFor(paths: Paths, step: ChainStep) {
  const proj = await projectEvidence(paths);
  const all = Object.values(proj.by_step).flat();
  return all
    .filter((e) => step.needs.includes(e.step_id))
    .map((e) => ({
      role: e.producer_role,
      evidence_id: e.evidence_id,
      kind: e.kind,
      summary: e.summary,
    }));
}

/**
 * Every observation a step may cite: the settled steps that recorded one, in
 * topology order, excluding the step itself.
 */
function upstreamGitObservations(
  chain: ResolvedChain,
  state: RunState,
  stepId: string,
): Array<{ step_id: string; observation: GitObservation }> {
  const out: Array<{ step_id: string; observation: GitObservation }> = [];
  for (const s of chain.topology) {
    if (s.step_id === stepId) continue;
    const observation = state.steps[s.step_id]?.last_git_observation;
    if (observation) out.push({ step_id: s.step_id, observation });
  }
  return out;
}

/**
 * Take one observation for a step that just settled (ADR-010 §5) and attach it
 * to that step's state, which the caller commits in the same transaction as the
 * settlement. An observation of this attempt therefore never belongs to another
 * one, and a restarted host reads the observation that goes with the settlement.
 *
 * Returns null when the tree is not observable. That is a recorded absence, not
 * a failure: settlement never depends on git.
 */
async function recordStepObservation(
  env: ExecutionEnv,
  repo: string,
  stepId: string,
  runState: RunState,
): Promise<GitObservation | null> {
  const observation = await observeGit(env, { repo });
  if (!observation) return null;
  const st = runState.steps[stepId];
  if (st) st.last_git_observation = observation;
  return observation;
}

async function projectionChannel(paths: Paths, channelId: string) {
  const msgs = await readMessages(paths);
  const inChan = msgs.filter((m) => m.channel_id === channelId);
  const lastId = inChan.reduce((mx, m) => (m.id > mx ? m.id : mx), 0);
  const lastVerdict = inChan.filter((m) => m.kind === "work.verdict").at(-1);
  return {
    last_message_id: lastId,
    outstanding_verdict: undefined,
    escalation_pending: inChan.some((m) => m.kind === "control.escalation"),
    system_done_seen: inChan.some((m) => m.kind === "system.done"),
  } as const;
}

/**
 * The chain document (ADR-010 §2) is a projection of the run state plus the
 * task identity each step owns. It is derived on every advance rather than
 * stored twice: the document is the projection, and `RunState` remains the
 * reducer's input.
 */
export function projectChainDocument(
  chain: ResolvedChain,
  run: RunState,
  taskIds: Record<string, { task_id: string; conversation_id: string }> = {},
  lastEntryIds: Record<string, string> = {},
): ChainDocument {
  const steps: ChainDocument["steps"] = {};
  for (const [stepId, step] of Object.entries(run.steps)) {
    const refs = taskIds[stepId];
    steps[stepId] = {
      status: step.status,
      attempts: step.attempts,
      remediation_loops: step.remediation_loops,
      last_execution_id: step.last_execution_id ?? null,
      task_id: refs?.task_id ?? null,
      conversation_id: refs?.conversation_id ?? null,
      last_entry_id: lastEntryIds[stepId] ?? null,
    };
  }
  return {
    status: run.status,
    entry_step: chain.entry_step_id,
    steps,
    reviewer_verdict: run.reviewer_verdict ?? null,
    close_reason: run.close_reason ?? null,
  };
}

export async function runToCompletion(
  ctx: SchedulerContext,
  incidentBrief: string,
): Promise<void> {
  const maxIters = ctx.maxIterations ?? 40;
  // One chain-run task owns the run and every step task (ADR-010 §2). Created
  // once and adopted by any later process, so the whole run is one tree in the
  // task graph rather than a set of unrelated AgentSessions.
  await ensureChainRunTask(ctx.paths.stateDir, ctx.paths.chainRunId, {
    chain_id: ctx.chain.chain_id,
  });
  // One substrate execution environment for the whole run: every observation is
  // an argv-array git call through it, never a shell (ADR-010 §5).
  const gitEnv = createChainExecutionEnv(ctx.targetRepo);
  // Step task identity carried across iterations and across processes: a
  // resumed host adopts the step tasks it finds instead of creating new ones.
  const storedTasks = await loadRunTaskRefs(ctx.paths.stateDir, ctx.paths.chainRunId);
  const currentStepTasks: Record<string, { task_id: string; conversation_id: string }> = {};
  const lastEntryIds: Record<string, string> = {};
  for (const [stepId, ref] of Object.entries(storedTasks?.step_tasks ?? {})) {
    currentStepTasks[stepId] = { task_id: ref.task_id, conversation_id: ref.conversation_id };
  }
  for (let iter = 0; iter < maxIters; iter++) {
    const run = (await loadRunState(ctx.paths))!;
    const evidence = await projectEvidence(ctx.paths);
    const channel = await projectionChannel(ctx.paths, ctx.channelId);
    const input: AuthoritativeInputs = {
      chain: ctx.chain,
      runState: run,
      evidence,
      channel,
      now: nowIso(),
    };
    const { newRunState, intents, logs } = (ctx.reduce ?? reduceChain)(input);
    const chainProgress = projectChainProgress(newRunState);
    // Facts become entries in the chain-run conversation in the same commit
    // that advances the document and the run state (ADR-010 §2): a fact and
    // the state it explains cannot disagree after a kill.
    const factEntryIds = await advanceChain(ctx, {
      facts: logs,
      document: projectChainDocument(ctx.chain, newRunState, currentStepTasks, lastEntryIds),
      runState: newRunState,
      chainProgress,
    });
    logs.forEach((l, i) => {
      const entryId = factEntryIds[i];
      if (entryId && l.step_id) lastEntryIds[l.step_id] = entryId;
    });

    // Reconcile beads for any newly-satisfied steps (spec §11: bounded Bead evidence/note).
    await reconcileBeads(ctx, run, newRunState, evidence, {
      stepTasks: currentStepTasks,
      lastEntryIds,
    });

    // Opt-in provenance receipts (slice 3, residual F1): when the run's
    // inputs carry a provenance config, each newly-satisfied step emits a
    // REAL non-production mutation receipt (designated scratch git commit).
    // No-op when provenance is not enabled.
    await emitStepProvenanceReceipts(ctx, run, newRunState);

    if (newRunState.status.startsWith("closed_")) {
      // Both close facts are durable entries: an operator reading the run
      // conversation sees the Epic close and the terminal status, not one of
      // the two.
      const closeFacts: RuntimeFact[] = [];
      const beadsMap = await loadBeadsMap(ctx.paths);
      if (beadsMap) {
        const epicId = chainEpicIdOf(beadsMap);
        let epicFailure: string | null = null;
        await closeBead(
          ctx.paths.beadsDbDir,
          epicId,
          `chain closed: ${newRunState.status} (verdict=${newRunState.reviewer_verdict ?? "-"})`,
        ).catch((e: any) => {
          // Surface — never silently swallow chain-authority disagreement.
          epicFailure = String(e?.message ?? e);
          process.stderr.write(`[scheduler] closing ChainRun Epic ${epicId} failed: ${epicFailure}\n`);
        });
        // The durable entry must never claim a close that did not happen: a
        // failed Epic close becomes an escalation fact, so a reader of the run
        // conversation sees the failure instead of a stderr line.
        const epicFact: RuntimeFact =
          epicFailure === null
            ? {
                ts: nowIso(),
                chain_id: ctx.chain.chain_id,
                role: "runtime",
                kind: "chain.close",
                detail: `ChainRun Epic ${epicId} closed`,
              }
            : {
                ts: nowIso(),
                chain_id: ctx.chain.chain_id,
                role: "runtime",
                kind: "escalation",
                detail: `ChainRun Epic ${epicId} close FAILED: ${epicFailure}`,
              };
        closeFacts.push(epicFact);
      }
      const closeFact: RuntimeFact = {
        ts: nowIso(),
        chain_id: ctx.chain.chain_id,
        kind: "chain.close",
        role: "runtime",
        detail: `terminal: ${newRunState.status}`,
      };
      closeFacts.push(closeFact);
      // The run task ends with the run: its document is retired in this same
      // commit, so the record copy written here is what a restart reads.
      await advanceChain(ctx, {
        facts: closeFacts,
        document: projectChainDocument(ctx.chain, newRunState, currentStepTasks, lastEntryIds),
        runState: newRunState,
        chainProgress: projectChainProgress(newRunState),
        settleRun: { status: newRunState.status },
          });
      // Emit only after the commit: a live observer must not report a terminal
      // state the store refused to record.
        await writeReportLogJsonSafe(ctx, newRunState, "closed");
      const term = terminalStateOf(newRunState.status);
      if (term) {
        await writeSreTriageBundle({
          paths: ctx.paths,
          runState: newRunState,
          targetRepo: ctx.targetRepo,
          terminalState: term,
          chainId: ctx.chain.chain_id,
          chainRunId: newRunState.chain_run_id,
          onFact: ctx.onFact,
          startedAt: (run as any).started_at ?? null,
        });
      }
      return;
    }
    if (intents.length === 0) {
      // Nothing to dispatch — either everything is running (should never happen in synchronous scheduler) or blocked
      // Name the real cause. A dead executor arm (e.g. a resume the declaration
      // asked for but storage could not honour) leaves a failed step behind; a
      // chain genuinely waiting on nothing leaves none.
      const failedSteps = Object.entries(newRunState.steps)
        .filter(([, st]) => st.status === "failed")
        .map(([id, st]) => `${id}: ${st.last_error ?? "failed without a recorded reason"}`);
      const blockedFact: RuntimeFact = {
        ts: nowIso(),
        chain_id: ctx.chain.chain_id,
        kind: "escalation",
        role: "runtime",
        detail:
          failedSteps.length > 0
            ? `chain not closed and no intent can advance it — failed step(s): ${failedSteps.join("; ")}`
            : "reducer produced no intents and chain not closed — blocked",
      };
      const term = terminalStateOf(newRunState.status);
      if (term) {
        await writeSreTriageBundle({
          paths: ctx.paths,
          runState: newRunState,
          targetRepo: ctx.targetRepo,
          terminalState: term,
          chainId: ctx.chain.chain_id,
          chainRunId: newRunState.chain_run_id,
          onFact: ctx.onFact,
          startedAt: (run as any).started_at ?? null,
        });
      }
      if (newRunState.status !== "escalated") {
        newRunState.status = "blocked";
      }
      // A blocked run keeps its task open: the operator can resume it in the
      // same tree. Only an escalated run is terminal, and then the task ends.
      await advanceChain(ctx, {
        facts: [blockedFact],
        document: projectChainDocument(ctx.chain, newRunState, currentStepTasks, lastEntryIds),
        runState: newRunState,
        chainProgress: projectChainProgress(newRunState),
        ...(newRunState.status === "escalated" ? { settleRun: { status: newRunState.status } } : {}),
          });
      await writeReportLogJsonSafe(ctx, newRunState, newRunState.status === "escalated" ? "escalated" : "blocked");
      return;
    }

    // Execute each actionable intent in this vertical slice.
    // (Parallel advisor dispatch would happen naturally because the reducer
    // produces both advisor dispatch intents in the same batch; we honor that
    // by running them concurrently with Promise.all.)
    const routed = routeIntents(intents);
    const dispatchIntents = routed.active;
    // Both terminal (`terminalize`) and declarative (`wait`/`escalate`) intents
    // are journalled and never executed; only `active` intents reach an executor.
    const journalledIntents = [...routed.terminal, ...routed.declarative];
    if (routed.unhandled.length > 0) {
      // Fail loudly rather than silently dropping work the reducer decided, and
      // do not discard the reduce that produced it: record the run as blocked
      // with the same provenance the no-intent branch writes.
      const unhandledFacts: RuntimeFact[] = routed.unhandled.map((u) => ({
        ts: nowIso(),
        chain_id: ctx.chain.chain_id,
        role: "runtime",
        step_id: u.step_id,
        kind: "escalation" as const,
        detail: `scheduler has no executor for intent kind "${u.kind}" (step ${u.step_id}); refusing to drop it silently`,
      }));
      if (newRunState.status !== "escalated") {
        newRunState.status = "blocked";
      }
      await advanceChain(ctx, {
        facts: unhandledFacts,
        document: projectChainDocument(ctx.chain, newRunState, currentStepTasks, lastEntryIds),
        runState: newRunState,
        chainProgress: projectChainProgress(newRunState),
          });
      await writeReportLogJsonSafe(
        ctx,
        newRunState,
        newRunState.status === "escalated" ? "escalated" : "blocked",
      );
      return;
    }

    for (const t of journalledIntents) {
      await appendIntent(ctx.paths, t);
    }

    if (dispatchIntents.length > 0) {
      // One commit per dispatched step: the child task, its own conversation,
      // the `step.start` entry, the `dispatched` status and the idempotency key
      // that consumes the intent all land together (ADR-010 §3). Splitting them
      // leaves a window in which a step is recorded as dispatched with no task
      // to dispatch to and no way to re-dispatch it, because its key is already
      // processed.
      const dispatchStates: Record<string, RunState> = {};
      const dispatchFacts: RuntimeFact[] = [];
      // One accumulated state, not one per intent: rebuilding from the reduced
      // state would make each commit overwrite the previous one, so a batch of
      // two dispatches would keep only the last key and lose the earlier
      // step's `dispatched` mark before its activation starts.
      let current = newRunState;
      for (const intent of dispatchIntents) {
        const step = stepById(ctx.chain, intent.step_id);
        const state: RunState = {
          ...current,
          processed_intent_keys: Array.from(
            new Set([...(current.processed_intent_keys ?? []), intent.idempotency_key]),
          ),
          steps: {
            ...current.steps,
            [intent.step_id]: { ...current.steps[intent.step_id]!, status: "dispatched" },
          },
        };
        current = state;
        const st = state.steps[intent.step_id]!;
        const identity = makeIdentity(ctx.chain, step, st);
        const dispatchFact: RuntimeFact = {
          ts: nowIso(),
          chain_id: ctx.chain.chain_id,
          role: step.role,
          step_id: step.step_id,
          participant_id: identity.participant_id,
          kind: "step.start" as const,
          detail: `exec=${identity.execution_id} attempt=${identity.attempt}`,
        };
        const refs = await dispatchStepTask(ctx.paths.stateDir, ctx.paths.chainRunId, {
          stepId: intent.step_id,
          attempt: identity.attempt,
          executionId: identity.execution_id,
          fact: dispatchFact,
          document: projectChainDocument(ctx.chain, state, currentStepTasks, lastEntryIds),
          runState: state,
          idempotencyKey: intent.idempotency_key,
        });
        currentStepTasks[intent.step_id] = {
          task_id: refs.task_id,
          conversation_id: refs.conversation_id,
        };
        if (refs.entry_id) lastEntryIds[intent.step_id] = refs.entry_id;
        dispatchStates[intent.step_id] = state;
        dispatchFacts.push(dispatchFact);
        // Emitted after the commit that stored it, like every other fact here.
        ctx.onFact(dispatchFact);
      }
      for (const i of dispatchIntents) await appendIntent(ctx.paths, i);

      await Promise.all(
        dispatchIntents.map(async (intent) => {
          const step = stepById(ctx.chain, intent.step_id);
          const dispatchState = dispatchStates[intent.step_id] ?? newRunState;
          const st = dispatchState.steps[intent.step_id]!;
          const identity = makeIdentity(ctx.chain, step, st);
          const upstream = await upstreamEvidenceFor(ctx.paths, step);
          // dispatchState spreads the previous step state, so the recorded
          // session file and execution id survive; ctx.paths keeps the failure
          // text naming the derived transcript directory (#572 + #571).
          const resumeCheck =
            intent.kind === "resume" ? resumePrecondition(intent, dispatchState, ctx.paths) : null;
          if (resumeCheck && !resumeCheck.ok) {
            // The declaration asked to continue a session that storage does not
            // have. Fail closed with the real reason instead of silently
            // dispatching a fresh session or looping to maxIterations.
            // One fact, two consumers: `onFact` is the live observer (the CLI
            // logger), the same object is the durable write in `commitChain`
            // below. Emitting two separate literals would print twice and
            // store once.
            const failedFact: RuntimeFact = {
              ts: nowIso(),
              chain_id: ctx.chain.chain_id,
              role: step.role,
              step_id: step.step_id,
              participant_id: identity.participant_id,
              kind: "step.failed",
              detail: resumeCheck.reason,
            };
            const failedRun = (await loadRunState(ctx.paths))!;
            failedRun.steps[step.step_id]!.status = "failed";
            failedRun.steps[step.step_id]!.last_error = resumeCheck.reason;
            // A failed settlement is a settlement: it records the same boundary
            // observation, so the run's report shows the tree the failure left
            // behind instead of a gap that looks like a missing step.
            const failedObservation = await recordStepObservation(
              gitEnv,
              ctx.targetRepo,
              step.step_id,
              failedRun,
            );
            if (failedObservation) {
              failedFact.detail += ` · git ${describeGitObservation(failedObservation)}`;
              failedFact.meta = { ...failedFact.meta, git_observation: failedObservation };
            }
            await advanceChain(ctx, {
              facts: [failedFact],
              settleSteps: [
                { stepId: step.step_id, attempt: identity.attempt, status: "failed", error: resumeCheck.reason },
              ],
              document: projectChainDocument(ctx.chain, failedRun, currentStepTasks, lastEntryIds),
              runState: failedRun,
              chainProgress: projectChainProgress(failedRun),
                      });
            return;
          }
          try {
            const res = await (ctx.dispatch ?? dispatchActivation)({
              paths: ctx.paths,
              channelId: ctx.channelId,
              identity,
              resumePiSessionFile: resumeCheck?.ok ? resumeCheck.sessionFile : undefined,
              model: step.model,
              fallbackModel: step.fallback_model,
              targetRepo: ctx.targetRepo,
              assignmentPrompt: assignmentPrompt({
                chain: ctx.chain,
                step,
                identity,
                incidentBrief,
                upstreamEvidence: upstream,
                gitObservations: upstreamGitObservations(ctx.chain, dispatchState, step.step_id),
              }),
              onFact: ctx.onFact,
            });
            const doneFact: RuntimeFact = {
              ts: nowIso(),
              chain_id: ctx.chain.chain_id,
              role: step.role,
              step_id: step.step_id,
              participant_id: identity.participant_id,
              kind: res.agent_end_ok ? "step.done" : "step.failed",
              detail: res.agent_end_ok
                ? `agent_end ok, ${res.final_state_message_count} messages, pi_session=${res.pi_session_id ?? "?"}`
                : `agent_end error: ${res.agent_end_error}`,
              meta: {
                execution_id: res.execution_id,
                pi_session_id: res.pi_session_id,
              },
            };
            // Mark step as produced_result (evidence check happens in reducer),
            // settle its child task and record both in one commit.
            const nowRun = (await loadRunState(ctx.paths))!;
            const s = nowRun.steps[step.step_id]!;
            s.last_execution_id = res.execution_id;
            s.last_pi_session_id = res.pi_session_id;
            s.last_pi_session_file = res.session_file;
            s.last_agent_end_at = nowIso();
            s.status = res.agent_end_ok ? "produced_result" : "failed";
            s.last_error = res.agent_end_error;
            // Observe the tree the settled attempt left behind, in the same
            // commit that records the settlement (ADR-010 §5).
            const observation = await recordStepObservation(
              gitEnv,
              ctx.targetRepo,
              step.step_id,
              nowRun,
            );
            if (observation) {
              doneFact.detail += ` · git ${describeGitObservation(observation)}`;
              doneFact.meta = { ...doneFact.meta, git_observation: observation };
            }
            const settlement: ChainStepSettlement = {
              stepId: step.step_id,
              attempt: identity.attempt,
              status: s.status,
              error: res.agent_end_error ?? null,
            };
            const ids = await advanceChain(ctx, {
              facts: [doneFact],
              settleSteps: [settlement],
              document: projectChainDocument(ctx.chain, nowRun, currentStepTasks, lastEntryIds),
              runState: nowRun,
              chainProgress: projectChainProgress(nowRun),
                      });
            const entryId = ids[0];
            if (entryId) lastEntryIds[step.step_id] = entryId;
          } catch (e: any) {
            const nowRun = (await loadRunState(ctx.paths))!;
            nowRun.steps[step.step_id]!.status = "failed";
            nowRun.steps[step.step_id]!.last_error = String(e?.message ?? e);
            const dispatchFailure = await recordStepObservation(
              gitEnv,
              ctx.targetRepo,
              step.step_id,
              nowRun,
            );
            const failedFact: RuntimeFact = {
              ts: nowIso(),
              chain_id: ctx.chain.chain_id,
              role: step.role,
              step_id: step.step_id,
              kind: "step.failed",
              detail: `dispatch threw: ${String(e?.message ?? e)}`,
            };
            if (dispatchFailure) {
              failedFact.detail += ` · git ${describeGitObservation(dispatchFailure)}`;
              failedFact.meta = { ...failedFact.meta, git_observation: dispatchFailure };
            }
            const ids = await advanceChain(ctx, {
              facts: [failedFact],
              settleSteps: [
                {
                  stepId: step.step_id,
                  attempt: identity.attempt,
                  status: "failed",
                  error: String(e?.message ?? e),
                },
              ],
              document: projectChainDocument(ctx.chain, nowRun, currentStepTasks, lastEntryIds),
              runState: nowRun,
              chainProgress: projectChainProgress(nowRun),
                      });
            const entryId = ids[0];
            if (entryId) lastEntryIds[step.step_id] = entryId;
          }
        }),
      );
    }
  }

  // The cap is the one stop with no other trace: without this entry the run
  // conversation just ends, and a reader cannot tell that from a finished run.
  // The status stays what the last reduce left it — this is not a terminal
  // outcome — so the fact says explicitly that the run was abandoned mid-flight.
  const bailFact: RuntimeFact = {
    ts: nowIso(),
    chain_id: ctx.chain.chain_id,
    kind: "escalation",
    role: "runtime",
    detail: `scheduler hit max iterations (${maxIters}) — bailing; the run is not closed and its status is left as last reduced`,
  };
  const strandedRun = (await loadRunState(ctx.paths)) ?? null;
  if (strandedRun) {
    await advanceChain(ctx, {
      facts: [bailFact],
      document: projectChainDocument(ctx.chain, strandedRun, currentStepTasks, lastEntryIds),
      runState: strandedRun,
    });
  }
}

/** Note evidence + close beads for steps newly transitioned to satisfied (spec §11). */
async function reconcileBeads(
  ctx: SchedulerContext,
  prevRun: RunState,
  nextRun: RunState,
  evidence: import("./types.ts").EvidenceProjection,
  docCtx?: {
    stepTasks: Record<string, { task_id: string; conversation_id: string }>;
    lastEntryIds: Record<string, string>;
  },
): Promise<void> {
  const beadsMap = await loadBeadsMap(ctx.paths);
  if (!beadsMap) return;
  // Bead bookkeeping outcomes are durable entries too: a bead close that fails
  // for good must not survive only as a stderr line.
  const facts: RuntimeFact[] = [];
  for (const [stepId, next] of Object.entries(nextRun.steps)) {
    const prev = prevRun.steps[stepId];
    if (next.status !== "satisfied" || prev?.status === "satisfied") continue;
    const beadId = beadsMap.step_bead_ids[stepId];
    if (!beadId) continue;
    const stepEvidence = evidence.by_step[stepId] ?? [];
    const note = [
      `chain=${ctx.chain.chain_id} step=${stepId} exec=${next.last_execution_id ?? "-"}`,
      `attempts=${next.attempts} remediation_loops=${next.remediation_loops}`,
      "evidence:",
      ...stepEvidence.map((e) => `  ${e.evidence_id} kind=${e.kind}: ${e.summary}`),
    ].join("\n");

    // The two calls are not atomic, so they are reported separately: a landed
    // note with a failed close must not read as if neither happened. The step
    // stays `satisfied` either way — this is bookkeeping, and a failure here is
    // an escalation for the operator, never a failed step.
    let noteOk = false;
    let noteError: string | null = null;
    try {
      await noteBead(ctx.paths.beadsDbDir, beadId, note);
      noteOk = true;
    } catch (e: any) {
      noteError = String(e?.message ?? e);
    }
    let closeError: string | null = null;
    if (noteOk) {
      try {
        await closeBead(ctx.paths.beadsDbDir, beadId, `step ${stepId} satisfied by chain runtime`);
      } catch (e: any) {
        closeError = String(e?.message ?? e);
      }
    }

    if (noteOk && closeError === null) {
      facts.push({
        ts: nowIso(),
        chain_id: ctx.chain.chain_id,
        role: "runtime",
        step_id: stepId,
        kind: "step.satisfied",
        detail: `bead ${beadId} noted + closed (${stepEvidence.length} evidence)`,
      });
    } else {
      const what =
        noteError !== null
          ? `bead ${beadId} note FAILED: ${noteError}`
          : `bead ${beadId} noted, close FAILED: ${closeError}`;
      facts.push({
        ts: nowIso(),
        chain_id: ctx.chain.chain_id,
        role: "runtime",
        step_id: stepId,
        kind: "escalation",
        detail: `${what} — step ${stepId} stays satisfied; bead bookkeeping is not a step outcome`,
      });
    }
  }
  if (facts.length === 0) return;
  await advanceChain(ctx, {
    facts,
    document: projectChainDocument(ctx.chain, nextRun, docCtx?.stepTasks, docCtx?.lastEntryIds),
    runState: nextRun,
    chainProgress: projectChainProgress(nextRun),
  });
}

/**
 * The only way this file advances a run: one commit, then the facts that
 * commit persisted are emitted, in that order.
 *
 * Observer and store are reached by the same call on purpose. Every defect this
 * file has had was one fact object whose fate was decided by two independent
 * call sites — a success claimed after a failed close, a step labelled failed
 * for a bead failure, a fact emitted for a commit that never landed. A single
 * path makes that class unrepresentable rather than fixed site by site.
 *
 * Returns the entry id per fact, in the order the facts were given.
 */
async function advanceChain(
  ctx: SchedulerContext,
  args: {
    facts?: RuntimeFact[];
    document?: ReturnType<typeof projectChainDocument>;
    runState: RunState;
    chainProgress?: unknown;
    settleSteps?: ChainStepSettlement[];
    settleRun?: { status: string };
  },
): Promise<string[]> {
  const ids = await commitChain(ctx.paths.stateDir, ctx.paths.chainRunId, {
    facts: args.facts,
    document: args.document,
    runState: args.runState,
    chainProgress: args.chainProgress ?? projectChainProgress(args.runState),
    ...(args.settleSteps ? { settleSteps: args.settleSteps } : {}),
    ...(args.settleRun ? { settleRun: args.settleRun } : {}),
    // The mirrors are written here, once, rather than by each caller: they are
    // part of what an advance means, and a caller that forgot them would leave
    // `chain/run-state.json` frozen while the record moved on.
    mirrors: { runState: ctx.paths.runState, chainProgress: ctx.paths.chainProgress },
  });
  for (const fact of args.facts ?? []) ctx.onFact(fact);
  return ids;
}

function projectChainProgress(run: RunState) {
  return {
    chain_run_id: run.chain_run_id,
    status: run.status,
    reviewer_verdict: run.reviewer_verdict,
    last_reduce_at: run.last_reduce_at,
    steps: Object.fromEntries(
      Object.entries(run.steps).map(([k, v]) => [
        k,
        {
          status: v.status,
          attempts: v.attempts,
          remediation_loops: v.remediation_loops,
          last_execution_id: v.last_execution_id,
        },
      ]),
    ),
  };
}

/**
 * Convenience: emit runtime `system.done` when the coordinator-close has been satisfied
 * and no further work remains. Not currently called by the scheduler loop — the reducer
 * transitions to closed_* directly on evidence — but exposed for external drivers.
 */
export async function emitSystemDone(
  paths: Paths,
  channelId: string,
  finalStatus: string,
): Promise<void> {
  await runtimePost(paths, channelId, "system.done", { final_status: finalStatus });
}
