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
function noModels() {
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
 * The durable document contract is strict JSON, so the value is normalized by
 * a round trip through JSON: `undefined` members are dropped and non-finite
 * numbers (`NaN`, `Infinity`) become `null`. That matches what the file store
 * these records came from wrote, keeps the substrate and the mirror
 * byte-equivalent, and keeps a caller's own object from being aliased into the
 * document. A value that cannot be represented at all (`BigInt`, a cycle)
 * throws here instead of reaching storage.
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

export interface InflightAttempt {
  /** Identity of the process that opened the attempt. */
  host: string;
  /**
   * Process id of the opening process, recorded so a reader can test whether
   * that process still exists. `host` alone proves only "not me".
   */
  pid: number;
  step_id: string;
  attempt: number;
  execution_id: string | null;
  at: string;
}

/**
 * Identity of this host process. A different host token means the attempt was
 * opened by another process; it does NOT mean that process is gone. Liveness
 * is a separate question, answered by `isHolderGone`.
 */
const HOST_TOKEN = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

export function hostToken(): string {
  return HOST_TOKEN;
}

/**
 * Whether the process that opened an in-flight attempt is provably gone.
 *
 * A different host token is not evidence of death: two hosts can point at one
 * state directory, and the original defect this substrate replaced was exactly
 * both of them dispatching. Signal 0 tests existence without delivering a
 * signal. `EPERM` means the process exists but belongs to another user, which
 * is still alive; only `ESRCH` proves it is gone. An attempt recorded before
 * the pid was stored cannot be proven gone, so it is left alone: an
 * unprovable recovery is worse than a pending attempt, because settling a live
 * holder's attempt duplicates the work (ADR-010 §3).
 */
function isHolderGone(attempt: InflightAttempt): boolean {
  if (!Number.isInteger(attempt.pid) || attempt.pid <= 0) return false;
  try {
    process.kill(attempt.pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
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

/**
 * Whether a JSON document holds a value for a slot. `null` is the family's
 * "never stored": the empty family document leaves every Json slot at `null`,
 * so a document that exists proves nothing about the slot. An empty array or
 * object is a stored empty value and is NOT treated as absent — but for the
 * append lists, an empty bucket still cannot be distinguished from an empty
 * legacy run, so `readRecordsAt` answers from the mirror in that case.
 */
function hasValue(value: Json | undefined): boolean {
  return value !== undefined && value !== null;
}

/**
 * The file paths a run directory used before this substrate existed. A read
 * falls back to them only where the substrate holds no value; the first write
 * for such a run adopts them, so the substrate becomes the single record
 * without losing what the files held.
 */
export interface LegacyMirrors {
  runState?: string;
  chainProgress?: string;
  resolvedChain?: string;
  beadsMap?: string;
  designInputs?: string;
  evidenceIndex?: string;
  messages?: string;
  intents?: string;
}

const JSON_SLOT_MIRRORS: ReadonlyArray<[JsonDocSlot, keyof LegacyMirrors]> = [
  ["resolved_chain", "resolvedChain"],
  ["beads_map", "beadsMap"],
  ["design_inputs", "designInputs"],
];

const LIST_MIRRORS: ReadonlyArray<[AppendList, keyof LegacyMirrors]> = [
  ["evidence_index", "evidenceIndex"],
  ["messages", "messages"],
  ["intents", "intents"],
];

/**
 * Adopt a pre-substrate run directory into the record, once.
 *
 * A run directory can predate the substrate: it holds `run-state.json`,
 * `evidence/index.jsonl`, `channels/messages.jsonl` and the rest, and no
 * document. Serving such a run from a freshly created empty document would
 * drop every legacy record, which is silent data loss (the reducer would
 * re-dispatch satisfied steps). Adoption copies every mirror into the record
 * in one commit and is idempotent: a slot or list the substrate already holds
 * is never overwritten, so running it twice, or after a newer write, changes
 * nothing. After it commits, the substrate is the single record and the read
 * fallback can never disagree with it.
 *
 * Returns the fields adopted (empty when the record was already complete).
 */
export async function adoptLegacyMirrors(
  stateDir: string,
  chainRunId: string,
  mirrors: LegacyMirrors,
): Promise<string[]> {
  // Read every mirror BEFORE the commit, and skip the commit entirely when no
  // mirror holds anything. A commit that adopts nothing still creates the
  // document (`commitRunIf` commits either way), and a created empty document
  // is exactly the shadow this adoption exists to prevent.
  const legacyRunState = mirrors.runState ? await readJsonFile<RunState>(mirrors.runState) : null;
  const legacyProgress = mirrors.chainProgress
    ? await readJsonFile<Json>(mirrors.chainProgress)
    : null;
  const legacyJson = new Map<JsonDocSlot, Json>();
  for (const [slot, key] of JSON_SLOT_MIRRORS) {
    const target = mirrors[key];
    if (!target) continue;
    const value = await readJsonFile<Json>(target);
    if (value) legacyJson.set(slot, value);
  }
  const legacyLists = new Map<AppendList, Json[]>();
  for (const [list, key] of LIST_MIRRORS) {
    const target = mirrors[key];
    if (!target) continue;
    const value = await readJsonlFile<Json>(target);
    if (value.length > 0) legacyLists.set(list, value.map((record) => jsonSafe(record)));
  }

  const hasLegacy =
    legacyRunState !== null ||
    legacyProgress !== null ||
    legacyJson.size > 0 ||
    legacyLists.size > 0;
  if (!hasLegacy) return [];

  let adopted: string[] = [];
  await commitRunIf(stateDir, chainRunId, (doc) => {
    const taken: string[] = [];
    if (legacyRunState && !hasValue(doc.run_state)) {
      doc.run_state = jsonSafe(legacyRunState);
      taken.push("run_state");
    }
    if (legacyProgress && !hasValue(doc.chain_progress)) {
      doc.chain_progress = jsonSafe(legacyProgress);
      taken.push("chain_progress");
    }
    for (const [slot] of JSON_SLOT_MIRRORS) {
      const value = legacyJson.get(slot);
      if (value === undefined || hasValue(doc[slot])) continue;
      doc[slot] = value;
      taken.push(slot);
    }
    for (const [list] of LIST_MIRRORS) {
      const value = legacyLists.get(list);
      if (!value || (doc[list] ?? []).length > 0) continue;
      doc[list] = value;
      taken.push(list);
    }
    if (taken.length === 0) return false;
    adopted = taken;
    return true;
  });
  return adopted;
}

/**
 * Adopt only when the record is actually incomplete, so a steady-state write
 * costs one in-process snapshot and no commit. `adoptLegacyMirrors` itself is
 * the idempotent, guarded version.
 */
export async function adoptLegacyMirrorsIfNeeded(
  stateDir: string,
  chainRunId: string,
  mirrors: LegacyMirrors,
): Promise<string[]> {
  const doc = await snapshotRun(stateDir, chainRunId);
  const missing =
    !doc ||
    !hasValue(doc.run_state) ||
    !hasValue(doc.chain_progress) ||
    JSON_SLOT_MIRRORS.some(([slot]) => !hasValue(doc[slot])) ||
    LIST_MIRRORS.some(([list]) => (doc[list] ?? []).length === 0);
  return missing ? adoptLegacyMirrors(stateDir, chainRunId, mirrors) : [];
}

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
  await commitRun(stateDir, chainRunId, (doc) => {
    const previous = doc.run_state ? (doc.run_state as unknown as RunState) : null;
    doc.run_state = jsonSafe(runState);
    // The in-flight set is derived from the transition being committed, in
    // this commit: a step entering `dispatched` opens an attempt, a step
    // leaving it closes one. Nothing else has to remember to do it, and a
    // process killed after this commit leaves a durable record of the attempt
    // it had started (ADR-010 §3).
    doc.inflight = transitionInflight(previous, runState, doc.inflight ?? {});
  });
  // The mirror is written AFTER the commit, never inside it: a mirror write
  // inside a commit could leave the file ahead of the record if the commit
  // failed, and a mirror write error would abort a valid state change. A
  // mirror behind the record is the only safe direction, and the next commit
  // for this slot rewrites it.
  if (mirrorPath) await writeJsonMirror(mirrorPath, runState);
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
        pid: process.pid,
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
  // Settle attempts a dead process left in flight before answering. An attempt
  // whose holder is still alive is NOT settled: reading is not evidence of
  // death (see `isHolderGone`). When nothing is settled this performs no
  // commit, so a read never creates a document.
  await recoverInterruptedAttempts(
    stateDir,
    chainRunId,
    (run, stale, evidence) => settleInterrupted(run, stale, evidence),
    mirrorPath,
  );

  const doc = await snapshotRun(stateDir, chainRunId);
  if (hasValue(doc?.run_state)) return doc!.run_state as unknown as RunState;
  // A run directory produced before this storage existed, or hand-written by a
  // test, is still readable through its mirror. The mirror is read only where
  // the substrate has no value for that slot, so the two can never disagree
  // about which one is the record.
  if (mirrorPath) return readJsonFile<RunState>(mirrorPath);
  return null;
}

export async function saveChainProgressAt(
  stateDir: string,
  chainRunId: string,
  progress: unknown,
  mirrorPath?: string,
): Promise<void> {
  await commitRun(stateDir, chainRunId, (doc) => {
    doc.chain_progress = jsonSafe(progress);
  });
  if (mirrorPath) await writeJsonMirror(mirrorPath, progress);
}

export async function loadChainProgressAt(
  stateDir: string,
  chainRunId: string,
  mirrorPath?: string,
): Promise<ChainProgressValue | null> {
  const doc = await snapshotRun(stateDir, chainRunId);
  if (hasValue(doc?.chain_progress)) return doc!.chain_progress as unknown as ChainProgressValue;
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
  await commitRun(stateDir, chainRunId, (doc) => {
    doc[slot] = jsonSafe(value);
  });
  if (mirrorPath) await writeJsonMirror(mirrorPath, value);
}

export async function loadJsonAt<T>(
  stateDir: string,
  chainRunId: string,
  slot: JsonDocSlot,
  mirrorPath?: string,
): Promise<T | null> {
  const doc = await snapshotRun(stateDir, chainRunId);
  const value = doc ? doc[slot] : undefined;
  if (hasValue(value)) return value as unknown as T;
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
  // A first append for a list the substrate never recorded must carry the
  // mirror's records with it, so the legacy list is read BEFORE the commit and
  // written into the committed value. Otherwise this write would itself be the
  // silent loss: it would replace the legacy list with a one-element list.
  const legacy: Json[] = mirrorPath ? await readJsonlFile<Json>(mirrorPath) : [];
  let committed: Json[] = [];
  await commitRun(stateDir, chainRunId, (doc) => {
    const bucket = doc[list];
    if (bucket.length === 0 && legacy.length > 0) bucket.push(...legacy);
    bucket.push(jsonSafe(record));
    // Read the committed list while the transaction is live: the document is a
    // transaction overlay, and a value read out of it after the commit settles
    // is unusable.
    committed = bucket.map((entry) => jsonSafe(entry));
  });
  if (mirrorPath) await writeJsonlMirror(mirrorPath, committed);
}

export async function readRecordsAt<T>(
  stateDir: string,
  chainRunId: string,
  list: AppendList,
  mirrorPath?: string,
): Promise<T[]> {
  const doc = await snapshotRun(stateDir, chainRunId);
  // A non-empty list in the document is the record. An empty list is not: it
  // says the substrate never stored one, which is exactly the state of a run
  // directory created before the substrate existed. Answering `[]` there would
  // silently drop every legacy record (and the reducer would re-dispatch work
  // that had already happened), so the mirror is read as the only record.
  const stored = doc ? (doc[list] as unknown as T[]) : undefined;
  if (stored && stored.length > 0) return stored;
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
  await commitRun(stateDir, chainRunId, (doc) => {
    doc.cursors = { ...doc.cursors, [participantId]: jsonSafe(cursor) };
  });
  if (mirrorPath) await writeJsonMirror(mirrorPath, cursor);
}

export async function loadCursorAt<T>(
  stateDir: string,
  chainRunId: string,
  participantId: string,
  mirrorPath?: string,
): Promise<T | null> {
  const doc = await snapshotRun(stateDir, chainRunId);
  const value = doc?.cursors?.[participantId];
  if (hasValue(value)) return value as unknown as T;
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
// In-flight attempts: recovery is read, not inferred
// ---------------------------------------------------------------------------

export interface SettledInterruptedAttempt {
  step_id: string;
  attempt: number;
  execution_id: string | null;
  at: string;
}

/**
 * Settle attempts that a DEAD process left in flight. ADR-010 §3: an
 * interrupted model request counts as a failed attempt and is retried, so the
 * step becomes `ready` at the NEXT attempt number and the reducer re-dispatches
 * it. A step whose attempt belongs to a process that is still running — ours or
 * another host's — is left exactly as it is: settling a live holder's attempt
 * would duplicate the dispatch that is already in progress, which is the
 * original defect this substrate replaced. The decision and the resulting
 * state change happen in one commit, so a kill during recovery cannot
 * half-apply it; the filter is evaluated again inside that commit. When no
 * attempt is provably dead the commit is skipped entirely, so a plain read of
 * a current run never creates a document.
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
  const peek = await snapshotRun(stateDir, chainRunId);
  if (!peek) return [];
  const provablyDead = (inflight: Record<string, JsonObject> | undefined): InflightAttempt[] =>
    Object.values(inflight ?? {})
      .map((a) => a as unknown as InflightAttempt)
      .filter((a) => a.host !== HOST_TOKEN && isHolderGone(a));
  // No document, or a document with no dead attempt: nothing to settle, and
  // nothing to commit either. Creating a document here is what used to shadow
  // a pre-substrate run's mirrors.
  if (provablyDead(peek.inflight).length === 0) return [];

  let settled: SettledInterruptedAttempt[] = [];
  let settledRunState: RunState | null = null;
  await commitRunIf(stateDir, chainRunId, (doc) => {
    const stale = provablyDead(doc.inflight);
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
        // Snapshot while the transaction is live; `next` reads through the
        // document overlay, which cannot be read once the commit settles.
        settledRunState = jsonSafe(next) as unknown as RunState;
      }
    }
    const remaining = { ...doc.inflight };
    for (const s of settled) delete remaining[s.step_id];
    doc.inflight = remaining;
    return true;
  });
  // Post-commit, like every other mirror write (see `saveRunStateAt`).
  if (settledRunState && mirrorPath) await writeJsonMirror(mirrorPath, settledRunState);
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
