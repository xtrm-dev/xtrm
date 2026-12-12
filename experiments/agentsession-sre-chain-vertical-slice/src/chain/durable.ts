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
 *      `evidence/index.jsonl`, `channels/messages.jsonl`) are MIRRORS.
 *      `writeSreTriageBundle` reads the record, not the mirrors; `scripts/
 *      inspect.sh` and the threads viewer read the record for chain facts too.
 *      A mirror is always derived from the committed value and never read back
 *      as truth unless the substrate has no record for that run yet.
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
  defineDoc,
  defineDocFamily,
  defineEntry,
  defineExtension,
  defineSignal,
  defineTask,
  type JsonObject,
  type ConversationId,
  type SessionDocFamilyToken,
  type TaskDocToken,
  type TaskId,
  type Tx,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { obj, opt, str } from "@earendil-works/pi-schema";

import type {
  BeadsMap,
  ChainDocument,
  DesignInputsFingerprint,
  ResolvedChain,
  RunState,
  ChainFact,
  StepConversationOwner,
  StepExecutionState,
} from "./types.ts";

/**
 * The substrate execution environment a chain host runs read-only observations
 * through (ADR-010 §5).
 *
 * It is created and re-exported here because this module is the only place in
 * the chain code that names `pi-durable` (ADR-010 §1): a module that needs to
 * observe git asks this file for an environment instead of importing the
 * package itself, so an upstream API change stays a one-file change.
 */
export type { ExecutionEnv };

export function createChainExecutionEnv(cwd: string): ExecutionEnv {
  return new NodeExecutionEnv({ cwd });
}

// ---------------------------------------------------------------------------
// Chain run task model (ADR-010 §2)
// ---------------------------------------------------------------------------

/**
 * The two task kinds one chain run creates: the run task owns the run, and one
 * child step task is dispatched per step attempt. The kinds are registered on
 * the harness registry so a restarted host resolves its live tasks instead of
 * reporting them `missing_task`.
 */
export const CHAIN_RUN_TASK = "xtrm.chain_run" as const;
export const CHAIN_STEP_TASK = "xtrm.chain_step" as const;

/**
 * A step task is settled by the scheduler, never by itself: it sleeps on this
 * signal, keyed by `step:<step_id>:<attempt>`, so settlement is committed in
 * the same transaction as the fact that explains it.
 */
const StepSettled = defineSignal({
  name: "xtrm.chain.step_settled",
  version: 1,
  schema: obj({ status: str(), error: opt(str()) }),
});

/** Settles the chain-run task; keyed `run`, carrying the terminal chain status. */
const RunSettled = defineSignal({
  name: "xtrm.chain.run_settled",
  version: 1,
  schema: obj({ status: str() }),
});

type ChainTaskState = { phase: "waiting" };
type ChainTaskResult = { status: string; error?: string | null };

type ChainTaskInput = JsonObject;

function settleFromSignal(
  signalValue: { kind: string; value?: unknown } | undefined,
): { status: string; error?: string | null } | null {
  if (!signalValue || signalValue.kind !== "value") return null;
  const value = signalValue.value as { status: string; error?: string | null };
  return { status: value.status, error: value.error ?? null };
}

/** A step's settlement as its chain document records it, or null while unsettled. */
async function settleFromDocument(
  runtime: { snapshot(token: typeof CHAIN_TASK_DOC, taskId: TaskId, context: Context): Promise<JsonObject | undefined> },
  input: JsonObject,
  context: Context,
): Promise<ChainTaskResult | null> {
  const runTaskId = input.run_task_id;
  if (typeof runTaskId !== "string" || runTaskId.length === 0) return null;
  const document = (await runtime.snapshot(CHAIN_TASK_DOC, taskIdOf(runTaskId), context)) as
    | (JsonObject & { steps?: Record<string, { status?: string }> })
    | undefined;
  const status = document?.steps?.[String(input.step_id)]?.status;
  if (typeof status !== "string") return null;
  // `dispatched`/`running`/`waiting`/`ready` are genuinely unsettled: the
  // attempt started and has not been reported.
  if (!SETTLED_STEP_STATUSES.has(status)) return null;
  return { status, error: null };
}

/** Step statuses that mean the attempt reported and the step is no longer live. */
const SETTLED_STEP_STATUSES = new Set(["produced_result", "satisfied", "failed", "escalated"]);

/**
 * A step task owns exactly one conversation and one dial of work. It parks
 * itself immediately, because the host — not the task — performs the
 * dispatch; the host then settles it with `StepSettled`. This keeps the task
 * record honest across a restart: a live step task is a step whose attempt
 * started and has not been reported yet, which is exactly the state a resumed
 * run must find.
 */
const ChainStepTask = defineTask<ChainTaskInput, ChainTaskState, ChainTaskResult, object>({
  name: CHAIN_STEP_TASK,
  version: 1,
  initial: () => ({ phase: "waiting" }),
  phases: {
    waiting: async (task, runtime, context) => {
      const input = task.input as JsonObject;
      const key = `step:${String(input.step_id)}:${String(input.attempt)}`;
      // The document is the truth (ADR-010 §2), so a step also settles from it.
      // That covers the case the signal alone cannot: a host that died after
      // committing the settlement but before the task consumed the signal.
      const settled =
        settleFromSignal(await runtime.readSignal(StepSettled, key, context)) ??
        (await settleFromDocument(runtime, input, context));
      if (settled) {
        await runtime.commit(
          () => ({ status: "terminal", outcome: { status: "completed", result: settled } }),
          context,
        );
        return;
      }
      await runtime.commit(
        () => ({ status: "sleeping", checkpoint: { phase: "waiting" }, signals: [StepSettled.key(key)] }),
        context,
      );
    },
  },
  abort: async (_task, runtime, context) => {
    await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
  },
});

/**
 * The chain-run task owns the run conversation and every step task. It parks
 * on `RunSettled` so its record stays live (and its task document readable)
 * for exactly as long as the run is open, and ends when the chain does.
 */
const ChainRunTask = defineTask<ChainTaskInput, ChainTaskState, ChainTaskResult, object>({
  name: CHAIN_RUN_TASK,
  version: 1,
  initial: () => ({ phase: "waiting" }),
  phases: {
    waiting: async (_task, runtime, context) => {
      const settled = settleFromSignal(await runtime.readSignal(RunSettled, "run", context));
      if (settled) {
        await runtime.commit(
          () => ({ status: "terminal", outcome: { status: "completed", result: settled } }),
          context,
        );
        return;
      }
      await runtime.commit(
        () => ({ status: "sleeping", checkpoint: { phase: "waiting" }, signals: [RunSettled.key("run")] }),
        context,
      );
    },
  },
  abort: async (_task, runtime, context) => {
    await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
  },
});

const chainExtension = defineExtension({ name: "xtrm.chain", tasks: [ChainRunTask, ChainStepTask] });

function chainRegistry() {
  const registry = createRegistry();
  registry.install(chainExtension as never);
  return registry;
}

/**
 * One typed chain-fact entry: facts are standalone entries in the chain-run
 * conversation (ADR-010 §2), not a parallel JSONL log, and the kind union is
 * closed on what Pi does not know (ADR-010 §4). Per-step activity never reaches
 * this entry: Pi's own entries in the attempt's session file are that record.
 */
const ChainFactEntry = defineEntry<JsonObject>("xtrm.chain.fact");

/**
 * The live chain document, on the chain-run task (ADR-010 §2). A task document
 * is retired when its task ends, so the same value is also written to the
 * chain record below, which outlives the run task and answers the restart read.
 */
const CHAIN_TASK_DOC: TaskDocToken<JsonObject> = defineDoc<JsonObject>({
  kind: "xtrm.chain.state",
  version: 1,
  scope: "task",
  initial: () => ({}) as JsonObject,
  checkpointWhen: () => true,
});

// ---------------------------------------------------------------------------
// Storage handle: one Harness per host process per state directory
// ---------------------------------------------------------------------------

const STORAGE_FILENAME = "chains.sqlite";

const handles = new Map<string, Promise<Harness>>();
/** Harnesses this process has closed, so a second close is a no-op. */
const closedHandles = new WeakSet<Harness>();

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
    const harness = await Harness.open(
      storage,
      { models: noModels as any, registry: chainRegistry() },
      BACKGROUND_CONTEXT,
    );
    // Scheduling is off after open: the substrate recovers task records but
    // runs no phase until the host resumes it. The chain tasks are the tree the
    // operator watches, so they must advance — and they only ever park on a
    // signal or commit a settlement, so no model turn can run through them.
    harness.resume();
    return harness;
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
  /**
   * The last mirror write failure, or null when both mirrors are current. A
   * mirror is derived, so its failure never fails the commit that produced it;
   * this field is how a later reader learns which derived file is stale.
   */
  mirror_error: string | null;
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
    chain_document: null,
    mirror_error: null,
    run_task: null,
    fact_entry_ids: [],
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
 * sidecar files the substrate does not own (the run's mirrors, the scheduler's
 * intents). There is no activity log: chain facts are entries (ADR-010 §4) and
 * per-step activity is Pi's own session file.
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

// ---------------------------------------------------------------------------
// Chain run task model (ADR-010 §2): run task, step tasks, chain document
// ---------------------------------------------------------------------------
//
// One chain run creates one chain-run task that owns the run conversation and
// every step task; one child task per dispatched step owns exactly one
// conversation of its own. Both task kinds are registered above, so a
// restarted host adopts the tasks it finds instead of reporting them missing.
//
// The chain document is written twice per commit: onto the chain-run task (the
// live surface an operator drills into from the task graph) and onto the chain
// record (session scope, which outlives the run task and therefore answers the
// post-close and post-restart read).

/**
 * pi-durable brands its ids at the type level only; the values are the decimal
 * integers the storage stores. Stored task and conversation ids therefore come
 * back as strings and are narrowed here, in one place, rather than at each use.
 */
function taskIdOf(value: string | number): TaskId {
  return Number(value) as unknown as TaskId;
}
function conversationIdOf(value: string | number): ConversationId {
  return Number(value) as unknown as ConversationId;
}

/** Task identity stored on the chain record. */
export interface StoredRunTask {
  run_task_id: string;
  run_conversation_id: string;
  step_tasks: Record<string, { task_id: string; conversation_id: string; attempt: number }>;
}

export interface ChainRunTaskRefs {
  run_task_id: string;
  run_conversation_id: string;
  created: boolean;
}

export interface StepTaskRefs {
  task_id: string;
  conversation_id: string;
  attempt: number;
  created: boolean;
  entry_id: string | null;
}

/** The empty chain document a fresh run starts from. */
function emptyChainDocument(): ChainDocument {
  return {
    status: "initialized",
    entry_step: null,
    steps: {},
    reviewer_verdict: null,
    close_reason: null,
  };
}

/** A stored value, narrowed to the document shape, or null when there is none. */
function asChainDocument(value: unknown): ChainDocument | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Partial<ChainDocument>;
  if (typeof v.status !== "string") return null;
  return {
    status: v.status,
    entry_step: typeof v.entry_step === "string" ? v.entry_step : null,
    steps: (v.steps && typeof v.steps === "object" ? v.steps : {}) as ChainDocument["steps"],
    reviewer_verdict: v.reviewer_verdict ?? null,
    close_reason: v.close_reason ?? null,
  };
}

function storedRunTask(rec: Readonly<RunDoc> | RunDoc): StoredRunTask | null {
  const raw = rec.run_task as unknown as Partial<StoredRunTask> | null;
  if (!raw || typeof raw !== "object") return null;
  if (typeof raw.run_task_id !== "string" || typeof raw.run_conversation_id !== "string") return null;
  return {
    run_task_id: raw.run_task_id,
    run_conversation_id: raw.run_conversation_id,
    step_tasks: (raw.step_tasks && typeof raw.step_tasks === "object" ? raw.step_tasks : {}) as StoredRunTask["step_tasks"],
  };
}

/**
 * Adopt the run task a previous process created, or create it. Idempotent, so
 * a resumed host joins the same run task instead of starting a second tree.
 */
export async function ensureChainRunTask(
  stateDir: string,
  chainRunId: string,
  input: JsonObject = {},
): Promise<ChainRunTaskRefs> {
  const harness = await openChainStorage(stateDir);
  return harness.commit(async (tx: Tx) => {
    const rec = (await tx.doc(RUN_DOC, chainRunId, chainRunId)) as unknown as RunDoc;
    const existing = storedRunTask(rec);
    if (existing) {
      return {
        run_task_id: existing.run_task_id,
        run_conversation_id: existing.run_conversation_id,
        created: false,
      };
    }
    const conversation = await tx.createConversation({ ownership: { kind: "ownerless" } });
    const task = await tx.createTask(
      ChainRunTask,
      { chain_run_id: chainRunId, ...input } as ChainTaskInput,
      { ownership: { kind: "conversation" }, conversationId: conversation.id },
    );
    const taskDoc = (await tx.doc(CHAIN_TASK_DOC, taskIdOf(task as unknown as string | number))) as unknown as JsonObject;
    taskDoc.chain_run_id = chainRunId;
    Object.assign(taskDoc, jsonSafe(emptyChainDocument()));
    rec.run_task = jsonSafe({
      run_task_id: String(task),
      run_conversation_id: String(conversation.id),
      step_tasks: {},
    });
    rec.chain_document = jsonSafe(emptyChainDocument());
    rec.seq = (typeof rec.seq === "number" ? rec.seq : 0) + 1;
    return { run_task_id: String(task), run_conversation_id: String(conversation.id), created: true };
  }, BACKGROUND_CONTEXT);
}

/** The run task ids a finished or in-flight run stored, or null when none. */
export async function loadRunTaskRefs(stateDir: string, chainRunId: string): Promise<StoredRunTask | null> {
  const rec = await snapshotRun(stateDir, chainRunId);
  return rec ? storedRunTask(rec as RunDoc) : null;
}

/**
 * Dispatch one step as a child task of the run task, in one commit with the
 * step's own conversation, the fact that says so, and the document advance.
 * Returns the existing task when this attempt already has one (idempotent).
 */
export async function dispatchStepTask(
  stateDir: string,
  chainRunId: string,
  args: {
    stepId: string;
    attempt: number;
    executionId: string | null;
    document?: ChainDocument;
    fact?: ChainFact;
    /**
     * The run state this dispatch produces. Written in the SAME commit as the
     * child task, its conversation and its `step.start` entry, so "dispatched"
     * never exists without the task it dispatched (ADR-010 §3).
     */
    runState?: RunState;
    /** Idempotency key of the intent this dispatch consumes, in the same commit. */
    idempotencyKey?: string;
  },
): Promise<StepTaskRefs> {
  const harness = await openChainStorage(stateDir);
  return harness.commit(async (tx: Tx) => {
    const rec = (await tx.doc(RUN_DOC, chainRunId, chainRunId)) as unknown as RunDoc;
    const refs = storedRunTask(rec);
    if (!refs) throw new Error(`dispatchStepTask: run task for ${chainRunId} was never created`);
    const existing = refs.step_tasks[args.stepId];
    if (existing && existing.attempt === args.attempt) {
      return { ...existing, created: false, entry_id: null };
    }

    const runTaskId = taskIdOf(refs.run_task_id);
    const runConversationId = conversationIdOf(refs.run_conversation_id);
    // The step task is a child of the run task (it lives in the run
    // conversation, which pi-durable requires), and it OWNS the per-step
    // conversation its work runs in. Ownership is what the contract's evidence
    // reads: `scanConversations({ownerTaskId: stepTaskId})` returns exactly one
    // conversation per dispatched step, and context isolation lives there.
    const task = await tx.createTask(
      ChainStepTask,
      {
        step_id: args.stepId,
        attempt: args.attempt,
        execution_id: args.executionId,
        run_task_id: refs.run_task_id,
      },
      { ownership: { kind: "task", taskId: runTaskId } },
    );
    const conversation = await tx.createConversation({ ownership: { kind: "task", taskId: task } });
    let entryId: string | null = null;
    if (args.fact) {
      const entry = await tx.appendEntry(
        ChainFactEntry,
        runConversationId,
        { data: jsonSafe(args.fact) } as never,
      );
      entryId = String(entry.id);
      rec.fact_entry_ids = [...((rec.fact_entry_ids as string[] | null | undefined) ?? []), entryId];
    }

    refs.step_tasks[args.stepId] = {
      task_id: String(task),
      conversation_id: String(conversation.id),
      attempt: args.attempt,
    };
    rec.run_task = jsonSafe(refs);
    if (args.runState) {
      const state: RunState = args.idempotencyKey
        ? {
            ...args.runState,
            processed_intent_keys: Array.from(
              new Set([...(args.runState.processed_intent_keys ?? []), args.idempotencyKey]),
            ),
          }
        : args.runState;
      const previous = coerceRunState(rec.run_state);
      rec.run_state = jsonSafe(state);
      rec.inflight = transitionInflight(previous, state, (rec.inflight ?? {}) as Record<string, JsonObject>);
      rec.chain_progress = jsonSafe(projectProgressFor(state));
    }
    {
      // The document this commit writes is the one that names the step's own
      // task and conversation, so the projection and the ids cannot disagree.
      // The base is the caller's projection when given, else the stored
      // document: dispatching a step must never leave the stored ids behind,
      // because that is the second source of truth a reader would then trust.
      const stored = asChainDocument(rec.chain_document) ?? emptyChainDocument();
      const base = args.document ?? stored;
      // The projection supplies status; the stored document is the record of
      // which task and conversation each step was given. Merging the two keeps
      // a later dispatch (or a projection built before any dispatch) from
      // erasing ids an earlier commit already recorded.
      const carried: ChainDocument["steps"] = {};
      for (const [id, stepDoc] of Object.entries(base.steps)) {
        const previousStep = stored.steps[id];
        carried[id] = {
          ...stepDoc,
          task_id: stepDoc.task_id ?? previousStep?.task_id ?? null,
          conversation_id: stepDoc.conversation_id ?? previousStep?.conversation_id ?? null,
          last_entry_id: stepDoc.last_entry_id ?? previousStep?.last_entry_id ?? null,
        };
      }
      const stepDoc = carried[args.stepId];
      const document: ChainDocument = {
        ...base,
        steps: {
          ...carried,
          ...(stepDoc
            ? {
                [args.stepId]: {
                  ...stepDoc,
                  task_id: String(task),
                  conversation_id: String(conversation.id),
                },
              }
            : {}),
        },
      };
      const doc = (await tx.doc(CHAIN_TASK_DOC, runTaskId)) as unknown as JsonObject;
      Object.assign(doc, jsonSafe(document));
      rec.chain_document = jsonSafe(document);
    }
    rec.seq = (typeof rec.seq === "number" ? rec.seq : 0) + 1;
    return {
      task_id: String(task),
      conversation_id: String(conversation.id),
      attempt: args.attempt,
      created: true,
      entry_id: entryId,
    };
  }, BACKGROUND_CONTEXT);
}

export interface ChainStepSettlement {
  stepId: string;
  attempt: number;
  status: string;
  error?: string | null;
}

export interface ChainCommitArgs {
  /** Facts appended as entries to the chain-run conversation, in order. */
  facts?: ChainFact[];
  /** The chain document as it stands after this commit. */
  document?: ChainDocument;
  /** The run-state projection, when the caller advanced it. */
  runState?: RunState;
  /** The chain projection, when the caller advanced it. */
  chainProgress?: unknown;
  /** Step tasks settled by this commit. */
  settleSteps?: ChainStepSettlement[];
  /** Settle the chain-run task itself with this terminal status. */
  settleRun?: { status: string };
  /** Mirror paths, written only after the commit lands. */
  mirrors?: { runState?: string; chainProgress?: string };
}

/**
 * One commit for one scheduling advance: facts become entries in the chain-run
 * conversation, step tasks settle, the chain document and the run state move —
 * together or not at all (ADR-010 §2 and §3).
 *
 * Write order inside the commit is load-bearing: a transaction may not read a
 * table after writing one, so the signals (writes) come before the entry
 * appends (reads then writes), and documents may be read and written at any
 * point because they are not tables.
 */
/**
 * Re-deliver settlement to any live step task whose chain document already
 * records a settled status.
 *
 * The signal is the fast path, not the record: a host that committed the
 * settlement and died before the task consumed the signal leaves the task
 * sleeping and the document settled. Reconciliation makes the document win —
 * without it, a restarted run would show a step task that never ends even
 * though the step did. Re-delivering is idempotent (`duplicate`), so this runs
 * on every advance.
 */
async function reconcileSettledStepTasks(stateDir: string, chainRunId: string): Promise<void> {
  const harness = await openChainStorage(stateDir);
  const snapshot = await snapshotRun(stateDir, chainRunId);
  if (!snapshot) return;
  const refs = storedRunTask(snapshot as unknown as RunDoc);
  if (!refs) return;
  const document = asChainDocument((snapshot as unknown as RunDoc).chain_document);
  if (!document) return;
  for (const [stepId, ref] of Object.entries(refs.step_tasks)) {
    const status = document.steps[stepId]?.status;
    if (!status || !SETTLED_STEP_STATUSES.has(status)) continue;
    const task = await harness.getTask(taskIdOf(ref.task_id), BACKGROUND_CONTEXT);
    if (!task || task.state.status === "terminal") continue;
    // The signal schema takes an optional error; an explicit `undefined` key
    // is rejected as invalid, so the property is only present when set.
    await harness.signal(
      taskIdOf(ref.task_id),
      StepSettled,
      `step:${stepId}:${ref.attempt}`,
      { status },
      BACKGROUND_CONTEXT,
    );
  }
}

/**
 * Deliver the settlements this commit implies, each in its own transaction.
 * When the run settles, every step task it still owns is settled too: a run
 * task cannot end while a child is live, and an ended run has no live steps.
 */
async function deliverChainSignals(
  harness: Harness,
  stateDir: string,
  chainRunId: string,
  args: ChainCommitArgs,
): Promise<void> {
  const snapshot = await snapshotRun(stateDir, chainRunId);
  if (!snapshot) return;
  const refs = storedRunTask(snapshot as unknown as RunDoc);
  if (!refs) return;

  const signals: Array<{
    taskId: string;
    key: string;
    value: { status: string; error?: string };
    token: typeof StepSettled | typeof RunSettled;
  }> = [];
  if (args.settleRun) {
    const closingDoc = args.document ?? asChainDocument((snapshot as unknown as RunDoc).chain_document);
    for (const [stepId, ref] of Object.entries(refs.step_tasks)) {
      const status = closingDoc?.steps[stepId]?.status;
      signals.push({
        taskId: ref.task_id,
        key: `step:${stepId}:${ref.attempt}`,
        value: { status: status && SETTLED_STEP_STATUSES.has(status) ? status : "failed" },
        token: StepSettled,
      });
    }
  }
  for (const settlement of args.settleSteps ?? []) {
    const target = refs.step_tasks[settlement.stepId];
    if (!target) continue;
    // The signal schema takes an optional error; an explicit `undefined` key
    // is rejected as invalid, so the property is only present when set.
    const value =
      settlement.error === undefined || settlement.error === null
        ? { status: settlement.status }
        : { status: settlement.status, error: settlement.error };
    signals.push({
      taskId: target.task_id,
      key: `step:${settlement.stepId}:${settlement.attempt}`,
      value,
      token: StepSettled,
    });
  }
  if (args.settleRun) {
    signals.push({
      taskId: refs.run_task_id,
      key: "run",
      value: { status: args.settleRun.status },
      token: RunSettled,
    });
  }

  for (const signal of signals) {
    // A closed run's tasks are terminal, and signalling a terminal task throws
    // `Task N is terminal`. Resuming a closed run must not crash: nothing is
    // left to settle, which is what skipping says.
    const task = await harness.getTask(taskIdOf(signal.taskId), BACKGROUND_CONTEXT);
    if (task?.state.status === "terminal") continue;
    await harness.commit(async (tx: Tx) => {
      await tx.signal(taskIdOf(signal.taskId), signal.token, signal.key, signal.value);
    }, BACKGROUND_CONTEXT);
  }
}

export async function commitChain(
  stateDir: string,
  chainRunId: string,
  args: ChainCommitArgs,
): Promise<string[]> {
  await reconcileSettledStepTasks(stateDir, chainRunId);
  const harness = await openChainStorage(stateDir);
  const entryIds = await harness.commit(async (tx: Tx) => {
    const rec = (await tx.doc(RUN_DOC, chainRunId, chainRunId)) as unknown as RunDoc;
    const refs = storedRunTask(rec);
    // Table reads come before the first table write in a transaction, so the
    // run task's status is read here rather than next to the document write.
    const runTaskTerminal = refs
      ? (await tx.task(taskIdOf(refs.run_task_id)))?.state.status === "terminal"
      : false;
    const ids: string[] = [];

    if (refs) {
      const runConversationId = conversationIdOf(refs.run_conversation_id);
      for (const fact of args.facts ?? []) {
        const entry = await tx.appendEntry(
          ChainFactEntry,
          runConversationId,
          { data: jsonSafe(fact) } as never,
        );
        ids.push(String(entry.id));
      }
      if (ids.length > 0)
        rec.fact_entry_ids = [...((rec.fact_entry_ids as string[] | null | undefined) ?? []), ...ids];
    }

    if (args.document) {
      if (refs) {
        // A terminal task's document is retired, so advancing a closed run must
        // not try to write it: the record copy below is the durable projection
        // and stays readable for exactly that case.
        if (!runTaskTerminal) {
          const doc = (await tx.doc(CHAIN_TASK_DOC, taskIdOf(refs.run_task_id))) as unknown as JsonObject;
          Object.assign(doc, jsonSafe(args.document));
        }
      }
      rec.chain_document = jsonSafe(args.document);
    }
    if (args.runState) {
      // `previous` is the state this commit REPLACES, read before the overwrite.
      // Reading it after assignment compares the new state with itself, which
      // registers no transition and records no in-flight attempt — crash-resume
      // then has nothing to settle (ADR-010 §3).
      const previous = coerceRunState(rec.run_state);
      rec.run_state = jsonSafe(args.runState);
      rec.inflight = transitionInflight(
        previous,
        args.runState,
        (rec.inflight ?? {}) as Record<string, JsonObject>,
      );
    }
    if (args.chainProgress !== undefined && args.chainProgress !== null) {
      rec.chain_progress = jsonSafe(args.chainProgress);
    }
    rec.seq = (typeof rec.seq === "number" ? rec.seq : 0) + 1;
    return ids;
  }, BACKGROUND_CONTEXT);

  // Settlements land AFTER the record, never before it: a settlement that fails
  // here is repaired by `reconcileSettledStepTasks` on the next advance, while
  // a settlement written before a commit that then fails would leave the step
  // task settled against a record that never advanced.
  await deliverChainSignals(harness, stateDir, chainRunId, args);

  // The commit has landed, so a mirror failure must not fail the advance: the
  // record accepted it, and reporting an error here would claim a failure for a
  // success — the inverse of the misreport this file has been fixing. The
  // failure is reported to the operator and recorded durably instead, in a
  // best-effort follow-up commit, so a later reader knows which mirror is stale.
  // The next advance that writes the mirrors clears it.
  await writeMirrorsBestEffort(stateDir, chainRunId, args);
  return entryIds;
}

/** Write the derived mirrors, recording rather than throwing a failure. */
async function writeMirrorsBestEffort(
  stateDir: string,
  chainRunId: string,
  args: { mirrors?: { runState?: string; chainProgress?: string }; runState?: RunState; chainProgress?: unknown },
): Promise<void> {
  const failures: string[] = [];
  if (args.mirrors?.runState && args.runState) {
    try {
      await writeJsonMirror(args.mirrors.runState, args.runState);
    } catch (e: any) {
      failures.push(`${args.mirrors.runState}: ${String(e?.message ?? e)}`);
    }
  }
  if (args.mirrors?.chainProgress && args.chainProgress !== undefined) {
    try {
      await writeJsonMirror(args.mirrors.chainProgress, args.chainProgress);
    } catch (e: any) {
      failures.push(`${args.mirrors.chainProgress}: ${String(e?.message ?? e)}`);
    }
  }

  const message = failures.length > 0 ? failures.join("; ") : null;
  for (const failure of failures) {
    process.stderr.write(`[durable] mirror write failed for ${chainRunId}: ${failure}\n`);
  }
  const snapshot = await snapshotRun(stateDir, chainRunId);
  const previous = (snapshot as unknown as RunDoc | undefined)?.mirror_error ?? null;
  if (message === null && previous === null) return;

  // Only reached when the state changed: a new failure, or a recovery from one.
  try {
    const harness = await openChainStorage(stateDir);
    await harness.commit(async (tx: Tx) => {
      const doc = (await tx.doc(RUN_DOC, chainRunId, chainRunId)) as unknown as RunDoc;
      doc.mirror_error = message;
      doc.seq = (typeof doc.seq === "number" ? doc.seq : 0) + 1;
    }, BACKGROUND_CONTEXT);
  } catch (e: any) {
    // Recording the failure is itself best-effort; the stderr line above is the
    // last resort and the record stays as it was.
    process.stderr.write(
      `[durable] could not record mirror failure for ${chainRunId}: ${String(e?.message ?? e)}\n`,
    );
  }
}

/** The record's commit counter: one increment per committed advance. */
export async function loadRecordSeq(stateDir: string, chainRunId: string): Promise<number | null> {
  const snapshot = await snapshotRun(stateDir, chainRunId);
  const seq = (snapshot as unknown as RunDoc | undefined)?.seq;
  return typeof seq === "number" ? seq : null;
}

/** Attempts this record says are in flight, keyed by step id, as stored. */
export async function loadInflight(
  stateDir: string,
  chainRunId: string,
): Promise<Record<string, JsonObject> | null> {
  const snapshot = await snapshotRun(stateDir, chainRunId);
  const value = (snapshot as unknown as RunDoc | undefined)?.inflight;
  return value && typeof value === "object" ? (value as Record<string, JsonObject>) : null;
}

/** The progress projection for a run state (mirror of `projectChainProgress`). */
function projectProgressFor(run: RunState) {
  const steps: Record<string, Json> = {};
  for (const [stepId, step] of Object.entries(run.steps)) {
    steps[stepId] = jsonSafe({
      status: step.status,
      attempts: step.attempts,
      remediation_loops: step.remediation_loops,
      last_execution_id: step.last_execution_id ?? null,
    });
  }
  return jsonSafe({
    chain_run_id: run.chain_run_id,
    status: run.status,
    reviewer_verdict: run.reviewer_verdict ?? null,
    last_reduce_at: run.last_reduce_at,
    steps,
  });
}

/** The last recorded mirror failure for a run, or null when both mirrors are current. */
export async function loadMirrorError(stateDir: string, chainRunId: string): Promise<string | null> {
  const snapshot = await snapshotRun(stateDir, chainRunId);
  const value = (snapshot as unknown as RunDoc | undefined)?.mirror_error;
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** Narrow a stored projection back to a `RunState`, or null. */
function coerceRunState(value: unknown): RunState | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Partial<RunState>;
  if (typeof v.chain_run_id !== "string" || typeof v.chain_id !== "string") return null;
  return v as RunState;
}

/**
 * The chain document as stored. `live` marks a read from the chain-run task's
 * own document; after the run task is terminal only the record copy exists,
 * and that copy is what a restart read returns.
 */
export async function loadChainDocument(
  stateDir: string,
  chainRunId: string,
): Promise<{ document: ChainDocument; live: boolean; run_task_id: string | null } | null> {
  const harness = await openChainStorage(stateDir);
  const rec = await snapshotRun(stateDir, chainRunId);
  if (!rec) return null;
  const refs = storedRunTask(rec as RunDoc);
  if (refs) {
    const live = asChainDocument(
      await harness.snapshot(CHAIN_TASK_DOC, taskIdOf(refs.run_task_id), BACKGROUND_CONTEXT),
    );
    if (live) return { document: live, live: true, run_task_id: refs.run_task_id };
  }
  const stored = asChainDocument((rec as RunDoc).chain_document);
  if (!stored) return null;
  return { document: stored, live: false, run_task_id: refs?.run_task_id ?? null };
}

/** Read the chain-run task's own document, ignoring the record copy. */
export async function loadChainTaskDocument(
  stateDir: string,
  chainRunId: string,
): Promise<ChainDocument | null> {
  const refs = await loadRunTaskRefs(stateDir, chainRunId);
  if (!refs) return null;
  const harness = await openChainStorage(stateDir);
  return asChainDocument(
    await harness.snapshot(CHAIN_TASK_DOC, taskIdOf(refs.run_task_id), BACKGROUND_CONTEXT),
  );
}

/**
 * Every conversation owned by the chain-run task, with its owning task ids.
 * This is the ownership evidence ADR-010 §2 asks for: one conversation per
 * dispatched step, normalised from the task graph rather than a log line.
 */
export async function listStepConversations(
  stateDir: string,
  chainRunId: string,
): Promise<StepConversationOwner[]> {
  const refs = await loadRunTaskRefs(stateDir, chainRunId);
  if (!refs) return [];
  const harness = await openChainStorage(stateDir);
  // Each step task owns its own conversation, so the evidence is a scan per
  // step task. Scanning by the run task would return only the run conversation
  // (its children's conversations are owned by the children) and would pass for
  // a run in which every step shared one conversation.
  const stepTasks = Object.entries(refs.step_tasks ?? {});
  return harness.commit(async (tx: Tx) => {
    const owners: StepConversationOwner[] = [];
    for (const [stepId, stepTask] of stepTasks) {
      const page = await tx.scanConversations({ ownerTaskId: taskIdOf(stepTask.task_id) }, 50);
      for (const conversation of page.items) {
        const owner = conversation.owner;
        if (!owner) continue;
        owners.push({
          step_id: stepId,
          conversation_id: String(conversation.id),
          task_id: String(owner.taskId),
          owner_task_id: String(owner.taskId),
          owner_conversation_id: String(owner.conversationId),
        });
      }
    }
    return owners;
  }, BACKGROUND_CONTEXT);
}

export interface ChainTaskNode {
  task_id: string;
  kind: string;
  owner_task_id: string | null;
  conversation_id: string;
  state: string;
  outcome?: string;
}

/**
 * Every task the run created, read from the durable task records (which keep
 * settled tasks) and, while they are live, from the task graph. A step task
 * that has settled leaves the graph but not this list.
 */
export async function listChainTasks(stateDir: string, chainRunId: string): Promise<ChainTaskNode[]> {
  const refs = await loadRunTaskRefs(stateDir, chainRunId);
  if (!refs) return [];
  const harness = await openChainStorage(stateDir);
  const runTaskId = taskIdOf(refs.run_task_id);
  const nodes: ChainTaskNode[] = [];
  const record = await harness.getTask(runTaskId, BACKGROUND_CONTEXT);
  if (record) {
    nodes.push({
      task_id: String(record.id),
      kind: record.kind,
      owner_task_id: record.owner === undefined ? null : String(record.owner),
      conversation_id: String(record.conversationId),
      state: (record.state as { status: string }).status,
      outcome: (record.state as { outcome?: { status?: string } }).outcome?.status,
    });
  }
  for (const [stepId, stepTask] of Object.entries(refs.step_tasks)) {
    const taskId = taskIdOf(stepTask.task_id);
    const child = await harness.getTask(taskId, BACKGROUND_CONTEXT);
    if (!child) continue;
    nodes.push({
      task_id: String(child.id),
      kind: child.kind,
      owner_task_id: child.owner === undefined ? null : String(child.owner),
      conversation_id: String(child.conversationId),
      state: (child.state as { status: string }).status,
      outcome: (child.state as { outcome?: { status?: string } }).outcome?.status,
    });
    void stepId;
  }
  return nodes;
}

/** Every fact entry in the chain-run conversation, oldest first. */
export async function readChainFacts(stateDir: string, chainRunId: string): Promise<ChainFact[]> {
  const refs = await loadRunTaskRefs(stateDir, chainRunId);
  if (!refs) return [];
  const harness = await openChainStorage(stateDir);
  const conversation = await harness.conversation(conversationIdOf(refs.run_conversation_id), BACKGROUND_CONTEXT);
  if (!conversation) return [];
  const facts: ChainFact[] = [];
  let cursor: number | undefined;
  for (;;) {
    const page = await conversation.entries(
      { order: "ascending" },
      200,
      cursor as never,
      BACKGROUND_CONTEXT,
    );
    for (const entry of page.items) {
      if (entry.kind !== ChainFactEntry.kind) continue;
      facts.push(entry.data as unknown as ChainFact);
    }
    if (!page.next) break;
    cursor = page.next as unknown as number;
  }
  return facts;
}
