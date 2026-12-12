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
 * Read-only by contract: `Harness.open(..., { readOnly: true })` recovers nothing, runs no task
 * and refuses every write, which is what a viewer of a session another process drives needs.
 * SQLite's own file locks keep it safe beside that writer.
 */

import { existsSync, readdirSync } from "node:fs"
import { homedir } from "node:os"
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

/** One read-only Harness per state directory, so a poll does not reopen SQLite. */
const harnesses = new Map<string, Promise<Harness>>()

function readOnlyHarness(stateDir: string): Promise<Harness> {
  const existing = harnesses.get(stateDir)
  if (existing) return existing
  const opened = (async () =>
    Harness.open(
      await openNodeSqliteStorage(join(stateDir, STORAGE_FILENAME)),
      { models: noModels as never, registry: createRegistry(), readOnly: true },
      BACKGROUND_CONTEXT,
    ))()
  // A failed open is not cached as a permanent failure: drop it so the next poll can retry.
  opened.catch(() => harnesses.delete(stateDir))
  harnesses.set(stateDir, opened)
  return opened
}

/** Close every cached reader. Tests call this; a server process exits with the handles. */
export async function closeChainStores(): Promise<void> {
  const open = [...harnesses.values()]
  harnesses.clear()
  for (const pending of open) {
    try {
      await (await pending).close(BACKGROUND_CONTEXT)
    } catch {
      // a reader that never opened has nothing to close
    }
  }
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

/**
 * The run ids under one state directory.
 *
 * Discovery is the run directory's own name — the address the store gives each run — because the
 * store does not list document family keys. What the run *is* is then read from the record, not
 * from these directories.
 */
export function listChainRunIds(stateDir: string): string[] {
  let entries: string[]
  try {
    entries = readdirSync(stateDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  } catch {
    return []
  }
  return entries.filter((id) => existsSync(join(stateDir, id, "chain", "resolved-chain.json"))).sort()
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

async function readDoc(stateDir: string, chainRunId: string): Promise<StoredRunDoc | null> {
  const harness = await readOnlyHarness(stateDir)
  const doc = (await harness.snapshot(RUN_DOC, chainRunId, BACKGROUND_CONTEXT)) as StoredRunDoc | undefined
  return doc ?? null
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
    for (const chainRunId of listChainRunIds(stateDir)) {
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
    const harness = await readOnlyHarness(stateDir)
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
