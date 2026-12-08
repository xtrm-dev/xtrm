/**
 * The ONLY module that imports @earendil-works/pi-durable (ADR-010 §1).
 *
 * The chain run record lives in one node-SQLite-backed durable `Harness` per
 * host process: run state, chain progress, the resolved chain, the beads map,
 * the evidence index, channel messages and cursors, and the dispatch intents.
 * A commit is the unit of atomicity, which is what makes resume a storage
 * property rather than a heuristic (ADR-010 §3): a step's entry and the state
 * advance that caused it land together, or neither lands.
 *
 * Two rules keep the surface small and an upstream API change a one-file
 * change:
 *
 *   1. No chain module imports pi-durable. Everything goes through the
 *      functions below, which mirror the shape the previous file store
 *      exposed, so call sites keep their call shapes.
 *   2. The substrate is authoritative. The files written next to it
 *      (`chain/run-state.json`, `projections/chain-progress.json`,
 *      `evidence/index.jsonl`, `channels/messages.jsonl`) are MIRRORS, kept
 *      only because `scripts/inspect.sh` and `writeSreTriageBundle` still read
 *      them until slice 03 re-points those consumers. A mirror is always
 *      derived from the committed value and never read back as truth unless
 *      the substrate has no record for that run yet.
 *
 * Storage discipline (ADR-010 §1): pi-durable provides no cross-process
 * locking, so exactly one process may hold a run's storage. The host opens the
 * storage once per state directory and every write goes through that harness.
 */

import * as crypto from "node:crypto";
import * as fsp from "node:fs/promises";
import * as path from "node:path";

import {
  Harness,
  createRegistry,
  defineDocFamily,
  type JsonObject,
  type SessionDocFamilyToken,
  type Tx,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";

import type { BeadsMap, DesignInputsFingerprint, ResolvedChain, RunState, StepExecutionState } from "./types.ts";

// ---------------------------------------------------------------------------
// Storage handle: one Harness per host process per state directory
// ---------------------------------------------------------------------------

const STORAGE_FILENAME = "chains.sqlite";

const handles = new Map<string, Promise<Harness>>();

/**
 * This substrate carries chain state only; no model turn runs through it in
 * this slice (per-step conversations arrive with slice 02). pi-durable wraps
 * whatever `models` hands it and never calls it while only documents are read
 * and written, so a stub keeps the slice independent of which pi-ai version
 * the durable package resolves for itself.
 */
function noModels(): any {
  const refuse = (what: string) => () => {
    throw new Error(`durable substrate: no model surface in this slice (attempted ${what})`);
  };
  return {
    getProviders: () => [],
    getProvider: () => undefined,
    getModels: () => [],
    getModel: () => undefined,
    getModelsOfType: () => [],
    getModelOfType: () => undefined,
    getAllModels: () => [],
    refresh: async () => {},
    checkAuth: async () => ({}),
    getAvailable: async () => [],
    getAvailableOfType: async () => [],
    getAllAvailable: async () => [],
    getAuth: async () => ({}),
    login: refuse("login"),
    logout: async () => {},
    stream: refuse("stream"),
    complete: refuse("complete"),
    streamSimple: refuse("streamSimple"),
    completeSimple: refuse("completeSimple"),
    streamDeferred: refuse("streamDeferred"),
    fetchDeferred: refuse("fetchDeferred"),
    cancelDeferred: () => false,
    generateImages: refuse("generateImages"),
    classify: refuse("classify"),
  };
}

export function storagePath(stateDir: string): string {
  return path.join(stateDir, STORAGE_FILENAME);
}

/**
 * Open, or reuse, the harness that owns `stateDir`. A second call for the same
 * directory returns the same handle, so no two writers inside this process
 * race for one storage.
 */
export function openChainStorage(stateDir: string): Promise<Harness> {
  const file = storagePath(stateDir);
  const existing = handles.get(file);
  if (existing) return existing;
  const opened = (async () => {
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const storage = await openNodeSqliteStorage(file);
    return Harness.open(storage, { models: noModels as any, registry: createRegistry() }, BACKGROUND_CONTEXT);
  })();
  handles.set(file, opened);
  return opened;
}

export async function closeChainStorage(stateDir: string): Promise<void> {
  const file = storagePath(stateDir);
  const pending = handles.get(file);
  if (!pending) return;
  handles.delete(file);
  const harness = await pending;
  await harness.close(BACKGROUND_CONTEXT);
}

// ---------------------------------------------------------------------------
// The run document
// ---------------------------------------------------------------------------

/** One JSON value, as the durable document contract requires. */
type Json = JsonObject[string];

/**
 * The durable store accepts strict JSON only: `undefined` members and
 * non-finite numbers are rejected rather than dropped. The file store these
 * records came from accepted both by serializing them away. Normalizing on
 * write keeps the substrate and the mirror byte-equivalent to what callers
 * meant, and keeps a caller's own object from being aliased into the document.
 */
function jsonSafe<T>(value: T): Json {
  return JSON.parse(JSON.stringify(value)) as Json;
}

/**
 * One document per chain run. Every field is a sealed record segment; the
 * append-only segments (evidence, messages, intents) are mutated only inside
 * the commit that reads them, so two concurrent publishers cannot lose an
 * entry.
 *
 * Chain types are plain interfaces; they cross into the document as JSON
 * values and come back out through an explicit cast at this boundary. Nothing
 * inside the document is interpreted.
 */
interface RunDoc extends JsonObject {
  chain_run_id: string;
  /** Incremented per commit: a reader can order two snapshots of one run. */
  seq: number;
  run_state: Json;
  chain_progress: Json;
  resolved_chain: Json;
  beads_map: Json;
  design_inputs: Json;
  evidence_index: Json[];
  messages: Json[];
  intents: Json[];
  cursors: Record<string, Json>;
  /**
   * Attempts this record says are in flight, keyed by step id. Written in the
   * same commit as the `dispatched` status, so "which attempt was running when
   * the host died" is a stored fact rather than something a reader guesses
   * from an empty evidence directory (ADR-010 §3).
   */
  inflight: Record<string, JsonObject>;
}

type InflightAttemptJson = JsonObject;

export interface InflightAttempt {
  /** Identity of the process that opened the attempt. */
  host: string;
  step_id: string;
  attempt: number;
  execution_id: string | null;
  at: string;
}

/**
 * Identity of this host process. A record written by any other value belongs
 * to a process that is gone: ADR-010 §1 allows exactly one process to hold a
 * run's storage, so a different host on read means the writer died.
 */
const HOST_TOKEN = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

export function hostToken(): string {
  return HOST_TOKEN;
}

const RUN_DOC: SessionDocFamilyToken<RunDoc, string> = defineDocFamily<RunDoc, string>({
  kind: "xtrm.chain.run",
  version: 1,
  scope: "session",
  family: true,
  initial: (seed: string): RunDoc => ({
    chain_run_id: seed,
    seq: 0,
    run_state: null,
    chain_progress: null,
    resolved_chain: null,
    beads_map: null,
    design_inputs: null,
    evidence_index: [],
    messages: [],
    intents: [],
    cursors: {},
    inflight: {},
  }),
  // Chain docs stay small (a run state plus three append lists), so every
  // commit stores a complete base: a killed process resumes from one base
  // rather than replaying a delta chain.
  checkpointWhen: () => true,
});

async function commitRun(
  stateDir: string,
  chainRunId: string,
  mutate: (doc: RunDoc) => void | Promise<void>,
): Promise<void> {
  const harness = await openChainStorage(stateDir);
  await harness.commit(async (tx: Tx) => {
    const doc = (await tx.doc(RUN_DOC, chainRunId, chainRunId)) as unknown as RunDoc;
    await mutate(doc);
    doc.seq = (typeof doc.seq === "number" ? doc.seq : 0) + 1;
  }, BACKGROUND_CONTEXT);
}

/**
 * Read, decide and write one commit, skipping the commit when the decision is
 * "nothing to change". Used where the decision itself is a storage fact, so a
 * plain read followed by a separate write could lose the change to a kill.
 */
async function commitRunIf(
  stateDir: string,
  chainRunId: string,
  mutate: (doc: RunDoc) => boolean | Promise<boolean>,
): Promise<void> {
  const harness = await openChainStorage(stateDir);
  await harness.commit(async (tx: Tx) => {
    const doc = (await tx.doc(RUN_DOC, chainRunId, chainRunId)) as unknown as RunDoc;
    if (await mutate(doc)) doc.seq = (typeof doc.seq === "number" ? doc.seq : 0) + 1;
  }, BACKGROUND_CONTEXT);
}

async function snapshotRun(stateDir: string, chainRunId: string): Promise<Readonly<RunDoc> | undefined> {
  const harness = await openChainStorage(stateDir);
  return harness.snapshot(RUN_DOC, chainRunId, BACKGROUND_CONTEXT);
}

// ---------------------------------------------------------------------------
// Mirrors and sidecar files (never authoritative when the substrate has a value)
// ---------------------------------------------------------------------------

async function atomicWrite(target: string, data: string): Promise<void> {
  await fsp.mkdir(path.dirname(target), { recursive: true });
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const fh = await fsp.open(tmp, "w");
  try {
    await fh.writeFile(data);
    await fh.sync();
  } finally {
    await fh.close();
  }
  await fsp.rename(tmp, target);
}

async function writeJsonMirror(target: string, value: unknown): Promise<void> {
  await atomicWrite(target, JSON.stringify(value, null, 2) + "\n");
}

async function writeJsonlMirror(target: string, records: unknown[]): Promise<void> {
  const body = records.length > 0 ? records.map((r) => JSON.stringify(r)).join("\n") + "\n" : "";
  await atomicWrite(target, body);
}

async function readJsonlFile<T>(target: string): Promise<T[]> {
  let raw: string;
  try {
    raw = await fsp.readFile(target, "utf8");
  } catch {
    return [];
  }
  const out: T[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed) as T);
    } catch {
      /* skip malformed */
    }
  }
  return out;
}

async function readJsonFile<T>(target: string): Promise<T | null> {
  try {
    return JSON.parse(await fsp.readFile(target, "utf8")) as T;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Run state and chain progress
// ---------------------------------------------------------------------------

export async function saveRunStateAt(
  stateDir: string,
  chainRunId: string,
  runState: RunState,
  mirrorPath?: string,
): Promise<void> {
  await commitRun(stateDir, chainRunId, async (doc) => {
    const previous = doc.run_state ? (doc.run_state as unknown as RunState) : null;
    doc.run_state = jsonSafe(runState);
    // The in-flight set is derived from the transition being committed, in
    // this commit: a step entering `dispatched` opens an attempt, a step
    // leaving it closes one. Nothing else has to remember to do it, and a
    // process killed after this commit leaves a durable record of the attempt
    // it had started (ADR-010 §3).
    doc.inflight = transitionInflight(previous, runState, doc.inflight ?? {});
    if (mirrorPath) await writeJsonMirror(mirrorPath, runState);
  });
}

function transitionInflight(
  previous: RunState | null,
  next: RunState,
  current: Record<string, JsonObject>,
): Record<string, JsonObject> {
  const out: Record<string, JsonObject> = {};
  for (const [stepId, step] of Object.entries(next.steps ?? {})) {
    const before = previous?.steps?.[stepId]?.status;
    const existing = current[stepId] as JsonObject | undefined;
    if (step.status === "dispatched" && before !== "dispatched") {
      out[stepId] = jsonSafe({
        host: HOST_TOKEN,
        step_id: stepId,
        attempt: step.attempts,
        execution_id: step.last_execution_id ?? null,
        at: new Date().toISOString(),
      }) as JsonObject;
    } else if (step.status === "dispatched" && existing) {
      out[stepId] = existing;
    }
  }
  return out;
}

export async function loadRunStateAt(
  stateDir: string,
  chainRunId: string,
  mirrorPath?: string,
): Promise<RunState | null> {
  // Settle attempts another process left in flight before answering, so every
  // caller sees the state a live host would have. The decision is read from
  // the record: an attempt whose host token is not ours was interrupted, and
  // the evidence index in the same record says whether it published anything.
  await recoverInterruptedAttempts(
    stateDir,
    chainRunId,
    (run, stale, evidence) => settleInterrupted(run, stale, evidence),
    mirrorPath,
  );

  const doc = await snapshotRun(stateDir, chainRunId);
  if (doc?.run_state) return doc.run_state as unknown as RunState;
  // A run directory produced before this storage existed, or hand-written by a
  // test, is still readable through its mirror.
  if (mirrorPath) return readJsonFile<RunState>(mirrorPath);
  return null;
}

export async function saveChainProgressAt(
  stateDir: string,
  chainRunId: string,
  progress: unknown,
  mirrorPath?: string,
): Promise<void> {
  await commitRun(stateDir, chainRunId, async (doc) => {
    doc.chain_progress = jsonSafe(progress);
    if (mirrorPath) await writeJsonMirror(mirrorPath, progress);
  });
}

export async function loadChainProgressAt(
  stateDir: string,
  chainRunId: string,
  mirrorPath?: string,
): Promise<ChainProgressValue | null> {
  const doc = await snapshotRun(stateDir, chainRunId);
  if (doc?.chain_progress) return doc.chain_progress as unknown as ChainProgressValue;
  if (mirrorPath) return readJsonFile<ChainProgressValue>(mirrorPath);
  return null;
}

// ---------------------------------------------------------------------------
// Resolved chain, beads map, design inputs
// ---------------------------------------------------------------------------

type JsonDocSlot = "resolved_chain" | "beads_map" | "design_inputs";

/** The projection is a derived view; its concrete shape belongs to the scheduler. */
export type ChainProgressValue = Json;

export async function saveJsonAt(
  stateDir: string,
  chainRunId: string,
  slot: JsonDocSlot,
  value: ResolvedChain | BeadsMap | DesignInputsFingerprint,
  mirrorPath?: string,
): Promise<void> {
  await commitRun(stateDir, chainRunId, async (doc) => {
    doc[slot] = jsonSafe(value);
    if (mirrorPath) await writeJsonMirror(mirrorPath, value);
  });
}

export async function loadJsonAt<T>(
  stateDir: string,
  chainRunId: string,
  slot: JsonDocSlot,
  mirrorPath?: string,
): Promise<T | null> {
  const doc = await snapshotRun(stateDir, chainRunId);
  const value = doc ? doc[slot] : undefined;
  if (value) return value as unknown as T;
  if (mirrorPath) return readJsonFile<T>(mirrorPath);
  return null;
}

// ---------------------------------------------------------------------------
// Append-only records: evidence index, messages, intents
// ---------------------------------------------------------------------------

type AppendList = "evidence_index" | "messages" | "intents";

export async function appendRecordAt(
  stateDir: string,
  chainRunId: string,
  list: AppendList,
  record: unknown,
  mirrorPath?: string,
): Promise<void> {
  await commitRun(stateDir, chainRunId, async (doc) => {
    const bucket = doc[list];
    bucket.push(jsonSafe(record));
    if (mirrorPath) await writeJsonlMirror(mirrorPath, bucket);
  });
}

export async function readRecordsAt<T>(
  stateDir: string,
  chainRunId: string,
  list: AppendList,
  mirrorPath?: string,
): Promise<T[]> {
  const doc = await snapshotRun(stateDir, chainRunId);
  if (doc) return (doc[list] ?? []) as unknown as T[];
  if (mirrorPath) return readJsonlFile<T>(mirrorPath);
  return [];
}

// ---------------------------------------------------------------------------
// Channel cursors
// ---------------------------------------------------------------------------

export async function saveCursorAt(
  stateDir: string,
  chainRunId: string,
  participantId: string,
  cursor: unknown,
  mirrorPath?: string,
): Promise<void> {
  await commitRun(stateDir, chainRunId, async (doc) => {
    doc.cursors = { ...doc.cursors, [participantId]: jsonSafe(cursor) };
    if (mirrorPath) await writeJsonMirror(mirrorPath, cursor);
  });
}

export async function loadCursorAt<T>(
  stateDir: string,
  chainRunId: string,
  participantId: string,
  mirrorPath?: string,
): Promise<T | null> {
  const doc = await snapshotRun(stateDir, chainRunId);
  const value = doc?.cursors?.[participantId];
  if (value) return value as unknown as T;
  if (mirrorPath) return readJsonFile<T>(mirrorPath);
  return null;
}

// ---------------------------------------------------------------------------
// Sidecar files the substrate does not own
// ---------------------------------------------------------------------------

/**
 * Atomic JSON replace for a sidecar file the substrate does not own: run
 * inputs, specialist bindings, provenance receipts, evidence bodies. These
 * are per-file metadata written once, not the run record, so they keep their
 * own files. One implementation lives here so the deleted `util/fs.ts`
 * machinery has exactly one replacement.
 */
export async function writeSidecarJson(target: string, value: unknown): Promise<void> {
  await writeJsonMirror(target, value);
}

const appendLocks = new Map<string, Promise<void>>();

/**
 * Serialized JSONL append with a per-file mutex and fsync per record, for the
 * activity log (`forensics/events.jsonl`, removed by slice 03). The substrate
 * does not own this file, so it keeps the append semantics it always had.
 */
export async function appendSidecarJsonl(target: string, record: unknown): Promise<void> {
  const line = JSON.stringify(record) + "\n";
  const prev = appendLocks.get(target) ?? Promise.resolve();
  const doAppend = prev.then(async () => {
    await fsp.mkdir(path.dirname(target), { recursive: true });
    const fh = await fsp.open(target, "a");
    try {
      await fh.writeFile(line);
      await fh.sync();
    } finally {
      await fh.close();
    }
  });
  appendLocks.set(target, doAppend.catch(() => {}));
  await doAppend;
}

// ---------------------------------------------------------------------------
// Content hashing for evidence body refs
// ---------------------------------------------------------------------------

export function sha256Text(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex");
}

export type { JsonObject };

// ---------------------------------------------------------------------------
// In-flight attempts: recovery is read, not inferred
// ---------------------------------------------------------------------------

/**
 * Open an attempt in the same commit that moves the step to `dispatched`.
 * From this point a killed process leaves evidence that the attempt existed.
 */
export async function beginAttemptAt(
  stateDir: string,
  chainRunId: string,
  attempt: { step_id: string; attempt: number; execution_id?: string },
  at: string,
): Promise<void> {
  await commitRun(stateDir, chainRunId, (doc) => {
    doc.inflight = {
      ...doc.inflight,
      [attempt.step_id]: {
        host: HOST_TOKEN,
        step_id: attempt.step_id,
        attempt: attempt.attempt,
        execution_id: attempt.execution_id ?? null,
        at,
      },
    };
  });
}

/** Close an attempt in the commit that records its result. */
export async function endAttemptAt(stateDir: string, chainRunId: string, stepId: string): Promise<void> {
  await commitRun(stateDir, chainRunId, (doc) => {
    if (!(stepId in doc.inflight)) return;
    const next = { ...doc.inflight };
    delete next[stepId];
    doc.inflight = next;
  });
}

export interface SettledInterruptedAttempt {
  step_id: string;
  attempt: number;
  execution_id: string | null;
  at: string;
}

/**
 * Settle attempts that a previous process left in flight. ADR-010 §3: an
 * interrupted model request counts as a failed attempt and is retried, so the
 * step becomes `ready` at the NEXT attempt number and the reducer re-dispatches
 * it. A step whose attempt is still ours — this process, still running — is
 * left alone. The whole decision and the resulting state change happen in one
 * commit, so a kill during recovery cannot half-apply it.
 *
 * Returns the attempts that were settled.
 */
export async function recoverInterruptedAttempts(
  stateDir: string,
  chainRunId: string,
  applyToRunState: (
    runState: RunState,
    settled: SettledInterruptedAttempt[],
    evidence: unknown[],
  ) => RunState | null,
  mirrorPath?: string,
): Promise<SettledInterruptedAttempt[]> {
  let settled: SettledInterruptedAttempt[] = [];
  await commitRunIf(stateDir, chainRunId, async (doc) => {
    const stale = Object.values(doc.inflight ?? {})
      .filter((a) => (a as InflightAttemptJson).host !== HOST_TOKEN)
      .map((a) => a as unknown as InflightAttempt);
    if (stale.length === 0) return false;
    settled = stale.map((a) => ({
      step_id: a.step_id,
      attempt: a.attempt,
      execution_id: a.execution_id,
      at: a.at,
    }));
    const runState = doc.run_state ? (doc.run_state as unknown as RunState) : null;
    if (runState) {
      const next = applyToRunState(runState, settled, doc.evidence_index ?? []);
      if (next) {
        doc.run_state = jsonSafe(next);
        if (mirrorPath) await writeJsonMirror(mirrorPath, next);
      }
    }
    const remaining = { ...doc.inflight };
    for (const s of settled) delete remaining[s.step_id];
    doc.inflight = remaining;
    return true;
  });
  return settled;
}

/**
 * Apply the ADR-010 §3 rule to steps whose attempt was interrupted: the
 * interrupted attempt counts as a failed attempt, so the step is retried at
 * the NEXT attempt number. If the attempt published evidence before it died,
 * the step is left as `produced_result` for the reducer to promote from that
 * evidence instead of being dispatched again.
 */
function settleInterrupted(
  run: RunState,
  settled: SettledInterruptedAttempt[],
  evidence: unknown[],
): RunState | null {
  let changed = false;
  const next: RunState = { ...run, steps: { ...run.steps } };
  for (const attempt of settled) {
    const step = next.steps[attempt.step_id];
    if (!step) continue;
    if (step.status !== "dispatched" && step.status !== "running") continue;
    const published = evidence.some(
      (e: any) => e?.step_id === attempt.step_id && typeof e?.evidence_id === "string",
    );
    const updated: StepExecutionState = { ...step };
    if (published) {
      updated.status = "produced_result";
    } else {
      updated.status = "ready";
      updated.attempts = Math.max(step.attempts ?? attempt.attempt, attempt.attempt + 1);
      updated.last_error = `attempt ${attempt.attempt} interrupted (host ${attempt.at})`;
    }
    next.steps[attempt.step_id] = updated;
    changed = true;
  }
  return changed ? next : null;
}
