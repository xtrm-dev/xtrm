/**
 * Chain-run persistence.
 *
 * The run record is owned by the durable substrate (`src/chain/durable.ts`,
 * ADR-010 §1). This module is the shape the rest of the chain code already
 * speaks: it derives the run directory's paths and forwards every read and
 * write to the substrate. It holds no state and no write machinery of its own.
 *
 * The directory still looks the same to readers that have not been re-pointed
 * yet (slice 03 owns them): `chain/run-state.json`,
 * `projections/chain-progress.json`, `evidence/index.jsonl` and
 * `channels/messages.jsonl` are mirrors the substrate writes on each commit.
 * Evidence bodies, channel cursors, forensics and outputs stay plain files.
 *
 *   <state-dir>/
 *     chains.sqlite                 <- the durable substrate (authoritative)
 *     <chain-run-id>/
 *       design-inputs.json
 *       chain/{resolved-chain.json, run-state.json, beads-map.json, scheduler-intents.jsonl}
 *       channels/{messages.jsonl, cursors/<participant>.json}
 *       evidence/{index.jsonl, <evidence-id>.json}
 *       projections/chain-progress.json
 *       forensics/events.jsonl
 *       outputs/<participant>/
 *       pi-agent/<execution-id>/    <- one Pi transcript directory per attempt
 */

import * as path from "node:path";
import { ensureDir, readJsonSafe } from "../util/fs.ts";
import {
  adoptLegacyMirrorsIfNeeded,
  appendRecordAt,
  loadCursorAt,
  loadJsonAt,
  loadRunStateAt,
  readRecordsAt,
  saveChainProgressAt,
  saveCursorAt,
  saveJsonAt,
  saveRunStateAt,
  writeSidecarJson,
  type ChainRunTaskRefs,
  type ChainTaskNode,
  type LegacyMirrors,
  type StoredRunTask,
} from "./durable.ts";
import {
  ensureChainRunTask as ensureChainRunTaskAt,
  listChainTasks as listChainTasksAt,
  listStepConversations as listStepConversationsAt,
  loadChainDocument as loadChainDocumentAt,
  loadMirrorError as loadMirrorErrorAt,
  loadInflight as loadInflightAt,
  loadRecordSeq as loadRecordSeqAt,
  commitChain as commitChainAt,
  loadChainTaskDocument as loadChainTaskDocumentAt,
  loadRunTaskRefs as loadRunTaskRefsAt,
  readChainFacts as readChainFactsAt,
} from "./durable.ts";
import type {
  BeadsMap,
  ChainDocument,
  DesignInputsFingerprint,
  EvidenceEnvelope,
  MessageEnvelope,
  ParticipantCursor,
  ResolvedChain,
  RunState,
  RuntimeFact,
  SchedulerIntent,
  StepConversationOwner,
} from "./types.ts";

export interface Paths {
  /** The state directory that owns the durable storage for this run. */
  stateDir: string;
  chainRunId: string;
  root: string;
  designInputs: string;
  chainDir: string;
  resolvedChain: string;
  runState: string;
  beadsMap: string;
  intentsJsonl: string;
  channelsDir: string;
  messagesJsonl: string;
  cursorsDir: string;
  evidenceDir: string;
  evidenceIndex: string;
  projectionsDir: string;
  chainProgress: string;
  forensicsDir: string;
  forensicsEvents: string;
  outputsDir: string;
  piAgentDir: string;
  beadsDbDir: string;
}

export function paths(stateDir: string, chainRunId: string): Paths {
  const root = path.join(stateDir, chainRunId);
  return {
    stateDir,
    chainRunId,
    root,
    designInputs: path.join(root, "design-inputs.json"),
    chainDir: path.join(root, "chain"),
    resolvedChain: path.join(root, "chain", "resolved-chain.json"),
    runState: path.join(root, "chain", "run-state.json"),
    beadsMap: path.join(root, "chain", "beads-map.json"),
    intentsJsonl: path.join(root, "chain", "scheduler-intents.jsonl"),
    channelsDir: path.join(root, "channels"),
    messagesJsonl: path.join(root, "channels", "messages.jsonl"),
    cursorsDir: path.join(root, "channels", "cursors"),
    evidenceDir: path.join(root, "evidence"),
    evidenceIndex: path.join(root, "evidence", "index.jsonl"),
    projectionsDir: path.join(root, "projections"),
    chainProgress: path.join(root, "projections", "chain-progress.json"),
    forensicsDir: path.join(root, "forensics"),
    forensicsEvents: path.join(root, "forensics", "events.jsonl"),
    outputsDir: path.join(root, "outputs"),
    piAgentDir: path.join(root, "pi-agent"),
    beadsDbDir: path.join(root, "beads"),
  };
}

export async function initRunDir(p: Paths): Promise<void> {
  await ensureDir(p.root);
  await ensureDir(p.chainDir);
  await ensureDir(p.channelsDir);
  await ensureDir(p.cursorsDir);
  await ensureDir(p.evidenceDir);
  await ensureDir(p.projectionsDir);
  await ensureDir(p.forensicsDir);
  await ensureDir(p.outputsDir);
  await ensureDir(p.piAgentDir);
  await ensureDir(p.beadsDbDir);
}

// ---------------------------------------------------------------------------
// Run record through the substrate
// ---------------------------------------------------------------------------

export async function saveResolvedChain(p: Paths, chain: ResolvedChain): Promise<void> {
  await saveJsonAt(p.stateDir, p.chainRunId, "resolved_chain", chain, p.resolvedChain);
}
export async function loadResolvedChain(p: Paths): Promise<ResolvedChain | null> {
  return loadJsonAt<ResolvedChain>(p.stateDir, p.chainRunId, "resolved_chain", p.resolvedChain);
}

export async function saveRunState(p: Paths, run: RunState): Promise<void> {
  await adoptLegacyRun(p);
  await saveRunStateAt(p.stateDir, p.chainRunId, run, p.runState);
}
export async function loadRunState(p: Paths): Promise<RunState | null> {
  // Adopt a pre-substrate run directory before answering, so the record this
  // returns is the same record every later read and write sees. Adoption is
  // idempotent and only copies a mirror the record does not already hold, so a
  // current run pays one in-process snapshot and nothing else.
  await adoptLegacyRun(p);
  return loadRunStateAt(p.stateDir, p.chainRunId, p.runState);
}

export async function saveBeadsMap(p: Paths, m: BeadsMap): Promise<void> {
  await saveJsonAt(p.stateDir, p.chainRunId, "beads_map", m, p.beadsMap);
}
export async function loadBeadsMap(p: Paths): Promise<BeadsMap | null> {
  return loadJsonAt<BeadsMap>(p.stateDir, p.chainRunId, "beads_map", p.beadsMap);
}

export async function appendIntent(p: Paths, intent: SchedulerIntent): Promise<void> {
  await appendRecordAt(p.stateDir, p.chainRunId, "intents", intent, p.intentsJsonl);
}
export async function readIntents(p: Paths): Promise<SchedulerIntent[]> {
  return readRecordsAt<SchedulerIntent>(p.stateDir, p.chainRunId, "intents", p.intentsJsonl);
}

export async function saveDesignInputs(p: Paths, d: DesignInputsFingerprint): Promise<void> {
  await saveJsonAt(p.stateDir, p.chainRunId, "design_inputs", d, p.designInputs);
}

/**
 * Every mirror a run directory wrote before the substrate existed. Reading one
 * of these files directly is the compatibility path; writing them is a
 * projection of the record.
 */
export function legacyMirrors(p: Paths): LegacyMirrors {
  return {
    runState: p.runState,
    chainProgress: p.chainProgress,
    resolvedChain: p.resolvedChain,
    beadsMap: p.beadsMap,
    designInputs: p.designInputs,
    evidenceIndex: p.evidenceIndex,
    messages: p.messagesJsonl,
    intents: p.intentsJsonl,
  };
}

/**
 * Copy a pre-substrate run directory into the record, once. Explicit rather
 * than implicit: the call sites are `loadRunState` and `saveRunState`, so a run
 * is adopted when it is first read or first written, and never as a side
 * effect of an unrelated read. Idempotent and lossless — a slot the record
 * already holds is left alone (see `adoptLegacyMirrors`).
 */
export async function adoptLegacyRun(p: Paths): Promise<string[]> {
  return adoptLegacyMirrorsIfNeeded(p.stateDir, p.chainRunId, legacyMirrors(p));
}

// ---------------------------------------------------------------------------
// Channel record
// ---------------------------------------------------------------------------

export async function appendMessage(p: Paths, msg: MessageEnvelope): Promise<void> {
  await appendRecordAt(p.stateDir, p.chainRunId, "messages", msg, p.messagesJsonl);
}
export async function readMessages(p: Paths): Promise<MessageEnvelope[]> {
  return readRecordsAt<MessageEnvelope>(p.stateDir, p.chainRunId, "messages", p.messagesJsonl);
}

export function cursorPath(p: Paths, participantId: string): string {
  const safe = participantId.replace(/[^a-zA-Z0-9._-]+/g, "_");
  return path.join(p.cursorsDir, `${safe}.json`);
}
export async function saveCursor(p: Paths, c: ParticipantCursor): Promise<void> {
  await saveCursorAt(
    p.stateDir,
    p.chainRunId,
    c.participant_id,
    c,
    cursorPath(p, c.participant_id),
  );
}
export async function loadCursor(p: Paths, participantId: string): Promise<ParticipantCursor> {
  const existing = await loadCursorAt<ParticipantCursor>(
    p.stateDir,
    p.chainRunId,
    participantId,
    cursorPath(p, participantId),
  );
  return existing ?? { participant_id: participantId, last_read_id: 0, last_acked_id: 0 };
}

// ---------------------------------------------------------------------------
// Evidence index (the index is substrate; the bodies stay files)
// ---------------------------------------------------------------------------

export async function appendEvidenceIndex(p: Paths, ev: EvidenceEnvelope): Promise<void> {
  await appendRecordAt(p.stateDir, p.chainRunId, "evidence_index", ev, p.evidenceIndex);
}
export async function writeEvidenceBody(p: Paths, evidenceId: string, body: unknown): Promise<string> {
  const rel = `${evidenceId}.json`;
  await writeSidecarJson(path.join(p.evidenceDir, rel), body);
  return rel;
}
export async function readEvidenceIndex(p: Paths): Promise<EvidenceEnvelope[]> {
  return readRecordsAt<EvidenceEnvelope>(p.stateDir, p.chainRunId, "evidence_index", p.evidenceIndex);
}
export async function readEvidenceBody<T = unknown>(p: Paths, bodyRef: string): Promise<T | null> {
  return readJsonSafe<T>(path.join(p.evidenceDir, bodyRef));
}

// ---------------------------------------------------------------------------
// Projections and discovery
// ---------------------------------------------------------------------------

export async function saveChainProgress(p: Paths, projection: unknown): Promise<void> {
  await saveChainProgressAt(p.stateDir, p.chainRunId, projection, p.chainProgress);
}

/**
 * Directory holding the Pi transcripts of one execution attempt. One
 * directory per execution id, so concurrently dispatched steps never write
 * into the same session directory. A retried step gets a NEW execution id and
 * therefore a NEW directory.
 *
 * The execution id is already the injective, filesystem-safe encoding of the
 * participant and attempt (`executionId`), so this function does not sanitise
 * again: a second substitution pass (`[^A-Za-z0-9] -> _`) would fold two ids
 * that `executionId` separated back into one directory name, which is exactly
 * the collision XTRM-1295 fixed there. The id is validated instead, so an id
 * that is not a plain directory name fails closed with the id named rather
 * than being rewritten into another attempt's directory.
 *
 * A resume attempt does not create its session here: it opens the session file
 * recorded by the PREVIOUS attempt (`SessionManager.open`), so the earlier
 * conversation continues. This directory is then only the parent for new
 * branches of that session. An existing directory keeps the name it was
 * created with, and a recorded file is opened by its recorded path, so no run
 * that already recorded `last_pi_session_file` is invalidated by the encoding
 * change.
 */
export function piSessionDir(p: Paths, executionId: string): string {
  // Legacy ids used `[A-Za-z0-9-]` and new ids use `[a-z0-9_-]`; both are
  // plain, path-safe directory names and are joined unchanged.
  if (!/^[A-Za-z0-9._-]+$/.test(executionId) || executionId === "." || executionId === "..") {
    throw new Error(
      `execution id ${JSON.stringify(executionId)} is not a safe transcript directory name` +
        " (expected letters, digits, '.', '_' or '-', and not '.' or '..')",
    );
  }
  return path.join(p.piAgentDir, executionId);
}

// ---------------------------------------------------------------------------
// Chain run task model (ADR-010 §2)
// ---------------------------------------------------------------------------
//
// A chain run is one chain-run task with one child task per dispatched step,
// each child owning exactly one conversation. The chain document lives on that
// task while the run is open; the record keeps a copy so a restart or a
// post-close read returns the same document.

/** Create the run task for this chain, or adopt the one a previous process created. */
export async function ensureChainRunTask(p: Paths, input: Record<string, unknown> = {}): Promise<ChainRunTaskRefs> {
  return ensureChainRunTaskAt(p.stateDir, p.chainRunId, input as never);
}

/** The stored run task and step task ids, or null when none was created yet. */
export async function loadRunTaskRefs(p: Paths): Promise<StoredRunTask | null> {
  return loadRunTaskRefsAt(p.stateDir, p.chainRunId);
}

/**
 * The chain document as stored: `live` marks a read from the run task's own
 * document, which exists only while the run is open.
 */
export async function commitChain(
  p: Paths,
  args: Parameters<typeof commitChainAt>[2],
) {
  return commitChainAt(p.stateDir, p.chainRunId, args);
}

export async function readRecordSeq(p: Paths): Promise<number | null> {
  return loadRecordSeqAt(p.stateDir, p.chainRunId);
}

export async function readInflight(p: Paths): Promise<Record<string, unknown> | null> {
  return loadInflightAt(p.stateDir, p.chainRunId);
}

export async function loadMirrorError(p: Paths): Promise<string | null> {
  return loadMirrorErrorAt(p.stateDir, p.chainRunId);
}

export async function loadChainDocument(
  p: Paths,
): Promise<{ document: ChainDocument; live: boolean; run_task_id: string | null } | null> {
  return loadChainDocumentAt(p.stateDir, p.chainRunId);
}

/** The run task's own document only, ignoring the record copy. */
export async function loadChainTaskDocument(p: Paths): Promise<ChainDocument | null> {
  return loadChainTaskDocumentAt(p.stateDir, p.chainRunId);
}

/** One conversation per dispatched step, read from the task ownership relation. */
export async function listStepConversations(p: Paths): Promise<StepConversationOwner[]> {
  return listStepConversationsAt(p.stateDir, p.chainRunId);
}

/** The run task and every step task it created, settled or live. */
export async function listChainTasks(p: Paths): Promise<ChainTaskNode[]> {
  return listChainTasksAt(p.stateDir, p.chainRunId);
}

/** A run's facts as entries of the chain-run conversation, oldest first. */
export async function readChainFacts(p: Paths): Promise<RuntimeFact[]> {
  return readChainFactsAt(p.stateDir, p.chainRunId);
}
