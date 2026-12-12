/**
 * The chain-run read path (ADR-010 §4, XTRM-1289).
 *
 * A chain run is not a tmux pane, so it is not in the discovery the sidebar polls. Its record
 * is the durable substrate the chain runtime writes (`<state-dir>/chains.sqlite`), and the two
 * things the viewer shows come from two different places on purpose:
 *
 * - **Chain facts** are entries of the chain-run conversation: what XTRM knows and Pi does not
 *   (a step became ready, was dispatched, settled; a verdict was recorded; the run closed).
 *   They are read here as lines, in the order they were committed.
 * - **A step's transcript** is Pi's own session file for that attempt (`last_pi_session_file`,
 *   recorded by the scheduler). It is parsed by the same parser and normalizer every other
 *   transcript uses: the runtime's transcript format is not re-implemented for chains.
 *
 * Why this file imports `pi-durable` directly: the store is the only authority for the record,
 * and pi-durable is the only sanctioned reader. The import is confined to this module, with the
 * one document address it needs, so an upstream API change is a one-file change here too.
 *
 * Read-only by contract, in the strong sense: **nothing this module does writes into an
 * operator's state directory**. pi-durable 1.8.0 cannot open a store read-only — its
 * `SqliteStorage.open` always runs `applySqliteMigrations`, which opens a write transaction
 * (`CREATE TABLE IF NOT EXISTS` + `INSERT OR IGNORE`), so `{ mode: "read-only" }` fails with
 * "attempt to write a readonly database" before a single row is read. The viewer therefore
 * takes a copy of the store's files into a private temp directory and reads the copy. The
 * source files are only ever read; SQLite's own locks keep that safe beside the writer, and the
 * copy is refreshed when the source's files change (review 6312588749, finding 1).
 */

import { copyFile, mkdtemp, rm } from "node:fs/promises"
import { existsSync, readdirSync, statSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context"
import { Harness, createRegistry, defineDocFamily, type JsonObject } from "@earendil-works/pi-durable"
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node"

import type { ChainFactLine, ChainRunPayload, ChainRunSummary, ChainRunsPayload, ChainStepPayload, ChainStepRow, ViewerEvent } from "../src/shared/types.ts"
import { normalizeEvent, parseSessionFile } from "./session.ts"

/** How many chain facts one read returns; a run writes tens, not thousands. */
const FACT_PAGE = 200
/** The run document's kind, as the chain runtime stores it. An address, not an implementation. */
export const CHAIN_RUN_DOC_KIND = "xtrm.chain.run"
/** The fact entry's kind, as the chain runtime stores it. */
export const CHAIN_FACT_ENTRY_KIND = "xtrm.chain.fact"
const STORAGE_FILENAME = "chains.sqlite"

/**
 * The document address this reader shares with the runtime. Only reads pass through it; the
 * initial value is never written (a read-only Harness refuses the write) and is here because a
 * document family token requires one.
 */
const RUN_DOC = defineDocFamily<JsonObject, string>({
  kind: CHAIN_RUN_DOC_KIND,
  version: 1,
  scope: "session",
  family: true,
  initial: (seed: string) => ({ chain_run_id: seed }) as JsonObject,
  checkpointWhen: () => true,
})

/** No model turn can run through a read-only viewer; the surface is refused, never reached. */
const noModels = new Proxy(
  {},
  {
    get: () => () => {
      throw new Error("chain read path: the durable store has no model surface")
    },
  },
)

/**
 * A snapshot of one store: the private copy the viewer reads, and the version key it was taken
 * at. The copy is what makes the read safe — no row of the operator's database is opened for
 * writing, and no `-shm`/`-wal` file is created beside it.
 */
interface StoreSnapshot {
  /** Identity of the source files when the copy was taken; a commit changes it. */
  version: string
  /** The private directory holding the copy; removed when the snapshot is replaced. */
  dir: string
  harness: Harness
}

/** One snapshot per state directory, and at most one rebuild in flight per directory. */
const snapshots = new Map<string, StoreSnapshot>()
const rebuilding = new Map<string, Promise<StoreSnapshot | null>>()

/**
 * Identity of the store's files. A commit writes the WAL (and sometimes the database file at a
 * checkpoint), so both are part of the key: a snapshot is stale the moment either changes.
 */
function storeVersion(stateDir: string): string | null {
  const database = join(stateDir, STORAGE_FILENAME)
  try {
    const main = statSync(database)
    const wal = statSync(`${database}-wal`, { throwIfNoEntry: false })
    return `${main.mtimeMs}:${main.size}:${wal?.mtimeMs ?? 0}:${wal?.size ?? 0}`
  } catch {
    return null
  }
}

async function disposeSnapshot(snapshot: StoreSnapshot): Promise<void> {
  try {
    await snapshot.harness.close(BACKGROUND_CONTEXT)
  } catch {
    // a reader that never opened has nothing to close
  }
  await rm(snapshot.dir, { recursive: true, force: true })
}

/**
 * Copy the store's files and open the copy.
 *
 * The database file is copied first and the WAL second, so the only possible skew is a WAL
 * checkpointed between the two copies: then the database is newer than the WAL, which SQLite
 * reads as the state it already holds. A torn trailing WAL frame (a commit landing mid-copy) is
 * discarded by SQLite's own checksums. Either way the viewer sees a consistent, slightly older
 * state and the next refresh catches up.
 */
async function openSnapshot(stateDir: string, version: string): Promise<StoreSnapshot> {
  const dir = await mkdtemp(join(tmpdir(), "threads-chain-run-"))
  const target = join(dir, STORAGE_FILENAME)
  await copyFile(join(stateDir, STORAGE_FILENAME), target)
  try {
    await copyFile(`${join(stateDir, STORAGE_FILENAME)}-wal`, `${target}-wal`)
  } catch {
    // No WAL means everything is checkpointed; the database file alone is the state.
  }
  const harness = await Harness.open(
    await openNodeSqliteStorage(target),
    { models: noModels as never, registry: createRegistry(), readOnly: true },
    BACKGROUND_CONTEXT,
  )
  return { version, dir, harness }
}

/**
 * The snapshot to read, refreshed when the source changed. A caller that races a rebuild joins
 * it rather than opening a second copy of the same version.
 */
async function snapshotFor(stateDir: string): Promise<StoreSnapshot | null> {
  const version = storeVersion(stateDir)
  if (version === null) return null
  const cached = snapshots.get(stateDir)
  if (cached?.version === version) return cached
  const inflight = rebuilding.get(stateDir)
  if (inflight) return inflight
  const build = (async () => {
    const previous = snapshots.get(stateDir)
    snapshots.delete(stateDir)
    if (previous) await disposeSnapshot(previous)
    const snapshot = await openSnapshot(stateDir, version)
    snapshots.set(stateDir, snapshot)
    return snapshot
  })()
    .catch(() => null)
    .finally(() => rebuilding.delete(stateDir))
  rebuilding.set(stateDir, build)
  return build
}

/** Close every cached snapshot and remove its copy. Tests call this; a server exits with them. */
export async function closeChainStores(): Promise<void> {
  await Promise.allSettled([...rebuilding.values()])
  const open = [...snapshots.values()]
  snapshots.clear()
  rebuilding.clear()
  for (const snapshot of open) await disposeSnapshot(snapshot)
}

/**
 * The state directories this viewer reads.
 *
 * `THREADS_CHAIN_STATE_DIRS` (colon-separated) wins, so an operator can point the viewer at a
 * run under any state dir. The default is the chain runtime's own default, because that is
 * where a run lands when nobody passes `--state-dir`.
 */
export function chainStateDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const configured = (env.THREADS_CHAIN_STATE_DIRS ?? "")
    .split(":")
    .map((entry) => entry.trim())
    .filter(Boolean)
  const dirs = configured.length ? configured : [join(homedir(), ".cache", "agentsession-sre-chain-vertical-slice")]
  const seen = new Set<string>()
  const out: string[] = []
  for (const dir of dirs) {
    const path = resolve(dir)
    if (seen.has(path) || !existsSync(join(path, STORAGE_FILENAME))) continue
    seen.add(path)
    out.push(path)
  }
  return out
}

/** The document's JSON as this reader needs it; a read-only snapshot is not narrowed by pi-durable. */
interface StoredRunDoc {
  run_state?: {
    status?: string
    reviewer_verdict?: string | null
    close_reason?: string | null
    started_at?: string | null
    steps?: Record<
      string,
      {
        status?: string
        attempts?: number
        remediation_loops?: number
        last_execution_id?: string | null
        last_pi_session_file?: string | null
      }
    >
  } | null
  resolved_chain?: { chain_id?: string; topology?: Array<{ step_id: string; role: string }> } | null
  run_task?: { run_conversation_id?: string } | null
}

/** One run's document from the snapshot, or null when the record does not hold the run. */
async function readDoc(stateDir: string, chainRunId: string): Promise<StoredRunDoc | null> {
  const snapshot = await snapshotFor(stateDir)
  if (!snapshot) return null
  const doc = (await snapshot.harness.snapshot(RUN_DOC, chainRunId, BACKGROUND_CONTEXT)) as StoredRunDoc | undefined
  return doc ?? null
}

/**
 * Every run id under one state directory, read from the record.
 *
 * A directory is a candidate only because pi-durable lists no document family keys, but the
 * answer comes from the record: a run counts when its document reads, never because a mirror
 * file was written. A run whose mirror write failed is therefore visible (review 6312588749).
 */
export async function listChainRunIds(stateDir: string): Promise<string[]> {
  let candidates: string[]
  try {
    candidates = readdirSync(stateDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  } catch {
    return []
  }
  const held = await Promise.all(
    candidates.map(async (candidate) => ((await readDoc(stateDir, candidate)) ? candidate : null)),
  )
  return held.filter((candidate): candidate is string => candidate !== null).sort()
}

function summaryOf(stateDir: string, chainRunId: string, doc: StoredRunDoc): ChainRunSummary {
  const run = doc.run_state ?? {}
  const topology = doc.resolved_chain?.topology ?? []
  const roleOf = new Map(topology.map((step) => [step.step_id, step.role]))
  const steps: ChainStepRow[] = Object.entries(run.steps ?? {}).map(([stepId, step]) => ({
    stepId,
    role: roleOf.get(stepId) ?? "",
    status: step.status ?? "waiting",
    attempts: step.attempts ?? 0,
    remediationLoops: step.remediation_loops ?? 0,
    hasTranscript: Boolean(step.last_pi_session_file),
  }))
  return {
    stateDir,
    chainRunId,
    chainId: doc.resolved_chain?.chain_id ?? chainRunId,
    status: run.status ?? "unknown",
    startedAt: run.started_at ?? null,
    reviewerVerdict: run.reviewer_verdict ?? null,
    closeReason: run.close_reason ?? null,
    steps,
    capturedAt: Date.now(),
  }
}

/**
 * One run's document and summary, or null when the address is not a state directory this viewer
 * reads or the record does not hold the run. The state directory guard is here, once: a request
 * carries the directory, and a path that is not one of `chainStateDirs()` never reaches SQLite.
 */
async function loadRun(stateDir: string, chainRunId: string): Promise<{ doc: StoredRunDoc; summary: ChainRunSummary } | null> {
  if (!chainStateDirs().includes(resolve(stateDir))) return null
  try {
    const doc = await readDoc(stateDir, chainRunId)
    return doc ? { doc, summary: summaryOf(stateDir, chainRunId, doc) } : null
  } catch {
    return null
  }
}

/** One run's summary, or null when the record does not hold it. */
export async function chainRunSummary(stateDir: string, chainRunId: string): Promise<ChainRunSummary | null> {
  return (await loadRun(stateDir, chainRunId))?.summary ?? null
}

/** Every run the viewer can see, newest state dirs first, each read from its own record. */
export async function listChainRuns(dirs: string[] = chainStateDirs()): Promise<ChainRunsPayload> {
  const runs: ChainRunSummary[] = []
  let error: string | undefined
  for (const stateDir of dirs) {
    // Discovery already read each document once; the summary is taken from the same read.
    for (const chainRunId of await listChainRunIds(stateDir)) {
      try {
        const doc = await readDoc(stateDir, chainRunId)
        if (doc) runs.push(summaryOf(stateDir, chainRunId, doc))
      } catch (cause) {
        error = `chain record unreadable under ${stateDir}: ${cause instanceof Error ? cause.message : String(cause)}`
      }
    }
  }
  runs.sort((a, b) => (a.startedAt ?? "").localeCompare(b.startedAt ?? "") || a.chainRunId.localeCompare(b.chainRunId))
  return { runs, capturedAt: Date.now(), ...(error ? { error } : {}) }
}

/** A fact's own timestamp is the line's time; the entry id keeps lines stable across polls. */
function lineId(id: string): string {
  return id.replace(/[^a-zA-Z0-9:_-]+/g, "-")
}

/**
 * One run: its summary plus its chain facts, read from the chain-run conversation.
 *
 * The lines are the runtime's own words, verbatim: no capping, no renaming (ADR-010 §4). A UI
 * that needs a shorter form truncates at render time.
 */
export async function chainRun(stateDir: string, chainRunId: string): Promise<ChainRunPayload | null> {
  const loaded = await loadRun(stateDir, chainRunId)
  if (!loaded) return null
  const { doc, summary } = loaded
  const conversationId = doc.run_task?.run_conversation_id
  const facts: ChainFactLine[] = []
  if (conversationId) {
    const snapshot = await snapshotFor(stateDir)
    if (!snapshot) return { ...summary, facts: [] }
    const harness = snapshot.harness
    const conversation = await harness.conversation(conversationId as never, BACKGROUND_CONTEXT)
    if (conversation) {
      let cursor: number | undefined
      for (;;) {
        const page = await conversation.entries({ order: "ascending" }, FACT_PAGE, cursor as never, BACKGROUND_CONTEXT)
        for (const entry of page.items) {
          if (entry.kind !== CHAIN_FACT_ENTRY_KIND) continue
          // The entry's data IS the fact: the runtime commits it as the entry payload (the
          // same read its own adapter does), so there is no second envelope to unwrap.
          const fact = entry.data as Record<string, unknown> | undefined
          if (!fact || typeof fact.kind !== "string") continue
          const at = typeof fact.ts === "string" ? Date.parse(fact.ts) : Number.NaN
          facts.push({
            id: lineId(String(entry.id)),
            at: Number.isFinite(at) ? at : 0,
            kind: fact.kind,
            actor: String(fact.role ?? fact.participant_id ?? "runtime"),
            stepId: typeof fact.step_id === "string" ? fact.step_id : null,
            text: String(fact.detail ?? ""),
          })
        }
        if (!page.next) break
        cursor = page.next as unknown as number
      }
    }
  }
  return { ...summary, facts }
}

/**
 * One step's transcript, parsed from the Pi session file the scheduler recorded for the last
 * attempt of that step. The step task owns one conversation per attempt (ADR-010 §2), and the
 * attempt's own session file is that conversation's transcript on disk.
 */
export async function chainStepTranscript(stateDir: string, chainRunId: string, stepId: string): Promise<ChainStepPayload | null> {
  const loaded = await loadRun(stateDir, chainRunId)
  if (!loaded) return null
  const step = loaded.summary.steps.find((candidate) => candidate.stepId === stepId)
  if (!step) return null
  const stored = loaded.doc.run_state?.steps?.[stepId]
  const file = stored?.last_pi_session_file ?? null
  if (!file || !existsSync(file)) {
    return {
      stateDir,
      chainRunId,
      step: step.stepId,
      events: [],
      sessionFile: file,
      note: file ? `the recorded session file is gone: ${file}` : "this step has no recorded transcript yet",
      capturedAt: Date.now(),
    }
  }
  let events: ViewerEvent[] = []
  try {
    const parsed = parseSessionFile(file, undefined, { whole: true })
    const base = { id: `step:${step.stepId}`, name: step.role || step.stepId }
    events = parsed.events.map((raw, index) => {
      const id = typeof raw.id === "string" ? raw.id : null
      const onBranch = id ? parsed.branchIds.has(id) : true
      return normalizeEvent(raw, base, index, onBranch, { raw: false })
    })
  } catch (cause) {
    return {
      stateDir,
      chainRunId,
      step: step.stepId,
      events: [],
      sessionFile: file,
      note: `the transcript could not be parsed: ${cause instanceof Error ? cause.message : String(cause)}`,
      capturedAt: Date.now(),
    }
  }
  return { stateDir, chainRunId, step: step.stepId, events, sessionFile: file, capturedAt: Date.now() }
}
