import { closeSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs"
import { StringDecoder } from "node:string_decoder"
import { homedir } from "node:os"
import { join } from "node:path"

import {
  nestedActivations,
  orderActivations,
  type ActivationPhase,
  type ActivationTokens,
  type AskKind,
  type SpecialistActivation,
} from "../src/shared/specialists.ts"
import type { SpecialistEventRow, SpecialistVerb } from "../src/shared/specialist-events.ts"
import { agentInstanceKey, type AgentInstance } from "../src/shared/agent-key.ts"
import type { ViewerAgent, ViewerEvent } from "../src/shared/types.ts"
import { normalizeEvent, parseSessionFile, readSessionHeader, sessionIdFromFile, type ParsedFile } from "./session.ts"

/**
 * The dispatcher → activation join (XTRM-1062, docs/design/specialists.md §3).
 *
 * The edge is read from the DISPATCHER'S OWN TRANSCRIPT, which the viewer already parses:
 * `specialist_dispatch` is a tool call and its result carries the `activation_id`. The
 * activation's own transcript is an ordinary Pi session file (§3.1), so its shape gives the state
 * (§3.3). No observability database, no subprocess (§9).
 *
 * Cost: each poll stats the dispatcher transcript and reads only the appended bytes; a settled
 * activation's transcript costs one stat, because `parseSessionFile` caches by mtime and size
 * (§6).
 */

/** One `specialist_*` call the dispatcher made, kept until its result arrives. */
interface DispatchCall {
  name: string
  input: Record<string, unknown>
  at: number
}

/** One activation, as the dispatcher transcript states it. */
export interface Edge {
  id: string
  specialist: string
  work: string | null
  dispatchedAt: number
  order: number
  /** The dispatcher stopped it: the runtime disposed the session, so the row goes away (§4.3). */
  stopped: boolean
  /** A resume or retry started a new attempt: the activation's own transcript is the newer one. */
  resumedAt: number | null
  /** The latest settlement wake, when the dispatcher received one (Pi dispatchers do). */
  settled: { at: number; outcome: "completed" | "failed"; error: string | null } | null
  /** The latest ask wake, a hint only: the activation transcript holds the open ask itself. */
  ask: { at: number; kind: AskKind } | null
  /** The `specialist_result` the dispatcher read, when it did. */
  result: "completed" | "failed" | "uncertain" | null
}

/** The incremental cursor over one dispatcher transcript. */
interface Scan {
  /** The transcript this cursor belongs to. A pane that restarts writes a NEW session file, and an
   *  offset carried from the old one would read the new file from the middle and see nothing. */
  file: string | null
  offset: number
  calls: Map<string, DispatchCall>
  edges: Map<string, Edge>
  /** Every lifecycle event this transcript carried, keyed by the row's stable id. */
  rows: Map<string, SpecialistEventRow>
  /**
   * Dispatches the transcript states without naming their activation (a call made inside a
   * `codemode` cell): specialist and work ref only, consumed by the wake that names the activation.
   */
  pending: PendingDispatch[]
  order: number
}

/** A dispatch seen only through a nested tool call: no result, so no activation id yet. */
interface PendingDispatch {
  /** The nested call's own id: distinguishes two dispatches that share specialist, work and time. */
  id: string
  specialist: string
  work: string | null
  /** The nested call's own start, from the result's timestamp minus the call's duration. */
  at: number
}

interface PaneState {
  edges: Map<string, Edge>
  /** The lifecycle rows of this pane's transcript (docs/design/specialist-events.md). */
  rows: Map<string, SpecialistEventRow>
  /** The pane's own name: the addressee of every specialist-first row (`→ corefix`). */
  dispatcher: string
  files: Map<string, string>
  /** Every activation the pane's transcript establishes, before the visibility rule (§3.8). */
  all: SpecialistActivation[]
  view: SpecialistActivation[]
}

const scans = new Map<string, Scan>()
const panes = new Map<string, PaneState>()

const SESSIONS_ROOT = join(homedir(), ".pi", "agent", "sessions")

/** The session directory's slug for a cwd: the same encoding discovery uses (server/discover.ts:223). */
function encodeCwd(cwd: string): string {
  return `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`
}
const INDEX_TTL_MS = 60_000
/** A transcript's creation may trail its dispatch call by a moment; a resume/stop stands earlier. */
const DISPATCH_SLACK_MS = 120_000
/**
 * How long an unclaimed nested dispatch may stand in for a wake's dispatch time. A dispatch is
 * normally settled within minutes; this bound exists so a record left behind by a crashed or
 * interrupted activation cannot time an unrelated later dispatch of the same specialist.
 */
const PENDING_WINDOW_MS = 6 * 60 * 60 * 1000

/* ── dispatcher transcript: incremental scan ──────────────────────────────────────────────── */

function freshScan(): Scan {
  return { file: null, offset: 0, calls: new Map(), edges: new Map(), rows: new Map(), pending: [], order: 0 }
}

/**
 * One lifecycle row for an event the transcript states (design §3.4). The id is the activation,
 * the verb and the event's own time, so re-reading a transcript or a repeated delivery never
 * duplicates a row. The dispatcher's name is stamped when the pane is read (`specialistEventRows`).
 */
function addRow(
  scan: Scan,
  edge: Edge,
  verb: SpecialistVerb,
  at: number,
  extra: { body?: string | null; waking?: boolean; identity?: string } = {},
): void {
  const id = `${edge.id}:${verb}:${extra.identity ?? at}`
  if (scan.rows.has(id)) return
  scan.rows.set(id, {
    id,
    activationId: edge.id,
    verb,
    specialist: edge.specialist,
    work: edge.work ?? "",
    paneId: "",
    dispatcher: "",
    at,
    body: extra.body ?? undefined,
    waking: extra.waking === true,
  })
}

/** Stream the dispatcher log: lifecycle rows still derive from its entire history. */
function* appendedLines(file: string, scan: Scan): Generator<string> {
  let size: number
  try {
    size = statSync(file).size
  } catch {
    return
  }
  if (size < scan.offset) scan.offset = 0
  if (size === scan.offset) return
  const fd = openSync(file, "r")
  try {
    const buffer = Buffer.allocUnsafe(Math.min(size - scan.offset, 256 * 1024))
    const decoder = new StringDecoder("utf8")
    let position = scan.offset
    let carry = ""
    while (position < size) {
      const count = readSync(fd, buffer, 0, Math.min(buffer.length, size - position), position)
      if (count === 0) break
      const data = buffer.subarray(0, count)
      let start = 0
      for (let end = data.indexOf(10); end >= 0; end = data.indexOf(10, start)) {
        const line = carry + decoder.end(data.subarray(start, end))
        start = end + 1
        scan.offset = position + start
        carry = ""
        yield line
      }
      if (start < count) carry += decoder.write(data.subarray(start))
      position += count
    }
  } finally {
    closeSync(fd)
  }
}

function record(entry: Record<string, unknown>): Record<string, unknown> | null {
  const value = entry as unknown
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null
  return entry
}

function atOf(entry: Record<string, unknown>): number {
  const timestamp = entry.timestamp
  const parsed = typeof timestamp === "string" ? Date.parse(timestamp) : NaN
  return Number.isFinite(parsed) ? parsed : Date.now()
}

function textOfContent(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map((part) => (record(part as Record<string, unknown>)?.type === "text" ? String((part as Record<string, unknown>).text ?? "") : ""))
    .join("")
}

/**
 * The native tools, spelled as the activation host registers them
 * (`~/dev/specialists/src/tools/specialist/activation.tool.ts`: `specialist_dispatch`,
 * `specialist_stop_activation`, `specialist_resume`, `specialist_retry`, `specialist_result`), and as
 * the Pi extension registers the same names (`config/pi-extensions/native-specialists/index.mjs`).
 * The Claude plugin prefixes them (`mcp__plugin_specialists_specialists__…`), which `toolBase` strips.
 */
const TOOL = {
  dispatch: "specialist_dispatch",
  result: "specialist_result",
  stop: "specialist_stop_activation",
  resume: "specialist_resume",
  retry: "specialist_retry",
  reply: "specialist_reply",
  steer: "specialist_steer",
} as const

function toolBase(name: string): string {
  // Claude surfaces the plugin's tools as mcp__plugin_specialists_specialists__specialist_dispatch.
  const match = /specialist_[a-z_]+$/.exec(name)
  return match ? match[0] : name
}

function onCall(scan: Scan, id: string, rawName: string, input: Record<string, unknown> | null, at: number): void {
  const name = toolBase(rawName)
  if (!name.startsWith("specialist_")) return
  scan.calls.set(id, { name, input: input ?? {}, at })
}

function onResult(scan: Scan, callId: string, text: string, at: number): void {
  const call = scan.calls.get(callId)
  if (!call) return
  let payload: Record<string, unknown> = {}
  try {
    const parsed = JSON.parse(text) as unknown
    payload = record(parsed as Record<string, unknown>) ?? {}
  } catch {
    return
  }
  const activationId = typeof payload.activation_id === "string" ? payload.activation_id : null
  if (!activationId) return

  if (call.name === TOOL.dispatch) {
    if (payload.status !== "dispatched" || scan.edges.has(activationId)) return
    const issueRef = typeof payload.issue_ref === "string" ? payload.issue_ref : null
    const beadId = typeof payload.bead_id === "string" ? payload.bead_id : null
    const edge: Edge = {
      id: activationId,
      specialist: typeof payload.specialist === "string" ? payload.specialist : String(call.input.specialist ?? "specialist"),
      work: issueRef ?? beadId,
      dispatchedAt: call.at,
      order: scan.order++,
      stopped: false,
      resumedAt: null,
      settled: null,
      ask: null,
      result: null,
    }
    scan.edges.set(activationId, edge)
    addRow(scan, edge, "dispatched", call.at)
    return
  }

  const edge = scan.edges.get(activationId)
  if (!edge) return
  if (call.name === TOOL.reply || call.name === TOOL.steer) {
    // Real reverse-direction prose, not a lifecycle notification. A refused or unconfirmed
    // call stays a tool result in the dispatcher's turn, never a delivered message bubble.
    const reply = call.name === TOOL.reply
    const body = reply ? call.input.body : call.input.message
    if (payload.status !== (reply ? "answered" : "steered") || typeof body !== "string" || !body.trim()) return
    const id = reply && typeof payload.message_id === "string" ? payload.message_id : callId
    addRow(scan, edge, reply ? "replied" : "steered", at, { body, identity: id })
    if (reply && edge.ask && edge.ask.at <= at) edge.ask = null
  } else if (call.name === TOOL.stop) {
    // The native stop hands back { status: "stopped", activation_id, cancelled_asks? } once the
    // session is disposed, so the row leaves the tree for good (R3).
    if (payload.status === "stopped") {
      edge.stopped = true
      addRow(scan, edge, "stopped", call.at)
    }
  } else if (call.name === TOOL.resume || call.name === TOOL.retry) {
    // A new attempt keeps the activation id and writes a new session file: the stop no longer
    // stands and the transcript is the newer one (§3.5).
    if (payload.status === "resumed" || payload.status === "retried" || payload.status === "started") {
      edge.stopped = false
      edge.resumedAt = at
      edge.settled = null
      edge.ask = null
      edge.result = null
      addRow(scan, edge, call.name === TOOL.retry ? "retried" : "resumed", call.at)
    }
  } else if (call.name === TOOL.result) {
    const status = payload.status
    if (status === "completed" || status === "failed" || status === "uncertain") edge.result = status
  }
}

function onWake(scan: Scan, entry: Record<string, unknown>): void {
  const customType = entry.customType
  const details = record(entry.details as Record<string, unknown>)
  if (!details) return
  const activationId = typeof details.activationId === "string" ? details.activationId : null
  if (!activationId) return
  const at = atOf(entry)
  const edge = scan.edges.get(activationId) ?? edgeFromWake(scan, activationId, details, at)
  if (!edge) return
  if (customType === "specialist_settled") {
    const outcome = details.outcome === "failed" ? "failed" : "completed"
    const error = typeof details.error === "string" ? details.error : null
    if (!edge.settled || at >= edge.settled.at) edge.settled = { at, outcome, error }
    // The wake is the runtime's own event and it woke the dispatcher: its row sits above that turn.
    addRow(scan, edge, outcome === "failed" ? "failed" : "finished", at, { body: error, waking: true })
  } else if (customType === "specialist_ask") {
    const kind: AskKind = details.kind === "escalation" ? "escalation" : "question"
    if (!edge.ask || at >= edge.ask.at) edge.ask = { at, kind }
    addRow(scan, edge, kind === "escalation" ? "escalated" : "asked", at, {
      body: typeof details.body === "string" ? details.body : null,
      waking: true,
    })
  }
}

/** Ingest one entry of a dispatcher transcript, Pi or Claude shape. */
function ingest(scan: Scan, entry: Record<string, unknown>, provider: "pi" | "claude"): void {
  const at = atOf(entry)
  if (provider === "claude") {
    const message = record(entry.message as Record<string, unknown>)
    const content = Array.isArray(message?.content) ? (message.content as unknown[]) : []
    for (const raw of content) {
      const part = record(raw as Record<string, unknown>)
      if (!part) continue
      if (part.type === "tool_use" && typeof part.id === "string" && typeof part.name === "string") {
        onCall(scan, part.id, part.name, record(part.input as Record<string, unknown>), at)
      } else if (part.type === "tool_result" && typeof part.tool_use_id === "string") {
        onResult(scan, part.tool_use_id, textOfContent(part.content), at)
      }
    }
    return
  }

  if (entry.type === "custom_message") {
    onWake(scan, entry)
    return
  }
  const message = record(entry.message as Record<string, unknown>)
  if (!message) return
  const role = message.role
  if (role === "assistant") {
    const content = Array.isArray(message.content) ? (message.content as unknown[]) : []
    for (const raw of content) {
      const part = record(raw as Record<string, unknown>)
      if (part?.type === "toolCall" && typeof part.id === "string" && typeof part.name === "string") {
        onCall(scan, part.id, part.name, record(part.arguments as Record<string, unknown>), at)
      }
    }
  } else if (role === "toolResult" && typeof message.toolCallId === "string") {
    onResult(scan, message.toolCallId, textOfContent(message.content), at)
    ingestNested(scan, message, at)
  }
}

/**
 * A programmatic dispatch leaves no top-level `specialist_dispatch` call: the tool ran inside a
 * `codemode` cell, and the cell's result carries the calls it made as
 * `nestedCalls.calls[] = {id, name, status, arguments, durationMs}` (XTRM-1279). The nested RESULT is
 * not recorded, so the activation id is absent; the arguments are enough to hold the dispatch until
 * the wake names the activation (`edgeFromWake`). Cell output is never parsed: it is the model's own
 * `console.log`, and one capture on this host was truncated by the model with slice().
 */
function ingestNested(scan: Scan, message: Record<string, unknown>, at: number): void {
  const nested = record(message.nestedCalls as Record<string, unknown>)
  const calls = Array.isArray(nested?.calls) ? (nested.calls as unknown[]) : null
  if (!calls) return
  for (const raw of calls) {
    const call = record(raw as Record<string, unknown>)
    if (!call || typeof call.name !== "string" || toolBase(call.name) !== TOOL.dispatch) continue
    const args = record(call.arguments as Record<string, unknown>)
    const specialist = typeof args?.specialist === "string" ? args.specialist : null
    if (!specialist) continue
    const work =
      typeof args?.issue_ref === "string"
        ? args.issue_ref
        : typeof args?.bead_id === "string"
          ? args.bead_id
          : null
    const duration = typeof call.durationMs === "number" ? call.durationMs : 0
    const id = typeof call.id === "string" ? call.id : `${specialist}:${at}`
    const pending: PendingDispatch = { id, specialist, work, at: at - Math.max(0, duration) }
    // An offset reset replays the bytes already read; the same nested call must not stack up twice,
    // while two calls that merely share specialist, work and timestamp still both stand.
    if (!scan.pending.some((entry) => entry.id === pending.id)) scan.pending.push(pending)
  }
}

/**
 * The edge a settlement or ask wake establishes when no dispatch call named it (§3.3, XTRM-1279).
 *
 * The wake is the runtime's own record and carries the activation id, the specialist and the work
 * ref, so the row is exact for those fields. Only the dispatch moment comes from a pending nested
 * call, matched on specialist and work ref — never on timing alone. Without a match the wake's own
 * time is the dispatch time: the row still appears, one moment late.
 */
function edgeFromWake(
  scan: Scan,
  activationId: string,
  details: Record<string, unknown>,
  at: number,
): Edge | null {
  const specialist = typeof details.specialist === "string" && details.specialist ? details.specialist : null
  const work =
    typeof details.issueRef === "string"
      ? details.issueRef
      : typeof details.beadId === "string"
        ? details.beadId
        : null
  if (!specialist && !work) return null
  const sameSpecialist = (pending: PendingDispatch): boolean =>
    !specialist || pending.specialist.toLowerCase() === specialist.toLowerCase()
  // An exact specialist + work match first. Failing that, a pending call is taken only when it is
  // the single candidate for that specialist: an inline-contract dispatch states no work ref in its
  // arguments, and choosing between two pending calls is exactly the timing heuristic this join
  // refuses.
  const inWindow = (pending: PendingDispatch): boolean => pending.at <= at && at - pending.at <= PENDING_WINDOW_MS
  let index = work
    ? scan.pending.findIndex((pending) => inWindow(pending) && sameSpecialist(pending) && pending.work === work)
    : -1
  if (index < 0) {
    const candidates = scan.pending
      .map((pending, position) => ({ pending, position }))
      .filter((entry) => inWindow(entry.pending) && sameSpecialist(entry.pending))
    if (candidates.length === 1) index = candidates[0].position
  }
  const pending = index >= 0 ? scan.pending.splice(index, 1)[0] : null
  const edge: Edge = {
    id: activationId,
    specialist: specialist ?? pending?.specialist ?? "specialist",
    work: work ?? pending?.work ?? null,
    dispatchedAt: pending?.at ?? at,
    order: scan.order++,
    stopped: false,
    resumedAt: null,
    settled: null,
    ask: null,
    result: null,
  }
  scan.edges.set(activationId, edge)
  addRow(scan, edge, "dispatched", edge.dispatchedAt)
  return edge
}

/** The pane's edges, carried across a dispatcher transcript change (§3.7). */
function scanDispatcher(agent: ViewerAgent, paneKey: string): Map<string, Edge> {
  const state = paneState(paneKey)
  if (!agent.sessionFile) return state.edges
  let scan = scans.get(paneKey)
  if (!scan || scan.file !== agent.sessionFile) {
    // Keep the edges the pane's earlier transcript established (a restarted dispatcher still owns its
    // waiting specialists); only the incremental cursor starts over.
    const edges = new Map(scan?.edges ?? [])
    const calls = new Map(scan?.calls ?? [])
    const rows = new Map(scan?.rows ?? [])
    const pending = [...(scan?.pending ?? [])]
    scan = { ...freshScan(), file: agent.sessionFile, edges, calls, rows, pending, order: scan?.order ?? 0 }
    scans.set(paneKey, scan)
  }
  for (const line of appendedLines(agent.sessionFile, scan)) {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    const entry = record(parsed as Record<string, unknown>)
    if (entry) ingest(scan, entry, agent.provider)
  }
  state.dispatcher = agent.name
  for (const edge of scan.edges.values()) if (!state.edges.has(edge.id)) state.edges.set(edge.id, edge)
  for (const row of scan.rows.values()) if (!state.rows.has(row.id)) state.rows.set(row.id, row)
  return state.edges
}

function paneState(paneKey: string): PaneState {
  let state = panes.get(paneKey)
  if (!state) {
    state = { edges: new Map(), rows: new Map(), dispatcher: "", files: new Map(), all: [], view: [] }
    panes.set(paneKey, state)
  }
  return state
}

/* ── activation transcripts: which file belongs to which activation ───────────────────────── */

interface SessionFile {
  file: string
  /** The directory's slug: the activation's worktree path, encoded. */
  slug: string
  /** Creation time from the file name (`<ISO>_<uuid>.jsonl`), else mtime. */
  at: number
}

let indexAt = 0
let indexBySlug = new Map<string, SessionFile[]>()

/** `<2026-11-29T11-15-16-033Z>_<uuid>.jsonl`: the runtime writes the start time with dashes. */
function fileTime(file: string, mtime: number): number {
  const base = file.slice(file.lastIndexOf("/") + 1)
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z_/.exec(base)
  if (match) {
    const parsed = Date.parse(`${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z`)
    if (Number.isFinite(parsed)) return parsed
  }
  return mtime
}

/** Every `-sp-` session directory, refreshed once a minute (§6: 3.6-4.2 ms cold, ~0 warm). */
function index(): Map<string, SessionFile[]> {
  const now = Date.now()
  if (indexBySlug.size > 0 && now - indexAt < INDEX_TTL_MS) return indexBySlug
  const next = new Map<string, SessionFile[]>()
  let dirs: string[] = []
  try {
    dirs = readdirSync(SESSIONS_ROOT)
  } catch {
    dirs = []
  }
  for (const slug of dirs) {
    if (!slug.includes("-sp-")) continue
    let files: string[] = []
    try {
      files = readdirSync(join(SESSIONS_ROOT, slug))
    } catch {
      continue
    }
    const list: SessionFile[] = []
    for (const name of files) {
      if (!name.endsWith(".jsonl")) continue
      const file = join(SESSIONS_ROOT, slug, name)
      try {
        list.push({ file, slug, at: fileTime(file, statSync(file).mtimeMs) })
      } catch {
        continue
      }
    }
    if (list.length) next.set(slug, list.sort((a, b) => a.at - b.at))
  }
  indexBySlug = next
  indexAt = now
  return next
}

/** The worktree slug an activation's own session directory carries: `<repo>-sp-<role>-<work>`. */
function worktreeNeedle(edge: Edge): string | null {
  if (!edge.work) return null
  return `-sp-${edge.specialist.toLowerCase()}-${edge.work.toLowerCase()}-`
}

/**
 * The activation's own transcript: the earliest unclaimed session file in a directory for its
 * specialist and work ref, created at or after the dispatch (§3.1, §3.7).
 *
 * A read-tier activation runs in place, so no `-sp-` directory exists; its file then sits in the
 * dispatcher's own directory, and this fallback takes the same earliest-unclaimed rule.
 */
function assignTranscript(edge: Edge, agent: ViewerAgent, claimed: Set<string>): string | null {
  const needle = worktreeNeedle(edge)
  const candidates: SessionFile[] = []
  const bySlug = index()
  const slugs = [...bySlug.keys()]
  if (needle) {
    for (const slug of slugs) if (slug.includes(needle)) candidates.push(...(bySlug.get(slug) ?? []))
  }
  if (!candidates.length && agent.cwd) {
    const own = bySlug.get(encodeCwd(agent.cwd))
    if (own) candidates.push(...own)
  }
  const start = (edge.resumedAt ?? edge.dispatchedAt) - DISPATCH_SLACK_MS
  const live = candidates.filter((candidate) => candidate.at >= start)
  for (const candidate of live.sort((a, b) => a.at - b.at)) {
    if (claimed.has(candidate.file)) continue
    if (candidate.file === agent.sessionFile) continue
    claimed.add(candidate.file)
    return candidate.file
  }
  return null
}

/* ── the activation transcript's shape ────────────────────────────────────────────────────── */

interface Shape {
  phase: ActivationPhase
  askedAt: number | null
  askKind: AskKind | null
  lastActivityAt: number
  turns: number
  tokens: ActivationTokens | null
  model: string | null
  thinkingLevel: string | null
  worktree: string | null
  failedNote: string | null
}

// The hosts the activation runs under register exactly these two tools
// (`~/dev/specialists/src/activation/ask-tool.ts`: `ASK_TOOL = 'ask_coordinator'`,
// `ESCALATE_TOOL = 'escalate_to_coordinator'`); an open call to either is the blocked state.
const ASK_TOOLS: Record<string, AskKind> = { ask_coordinator: "question", escalate_to_coordinator: "escalation" }

function timestampOf(entry: Record<string, unknown>): number {
  return atOf(entry)
}

function shapeOf(parsed: ParsedFile): Shape {
  const open = new Map<string, { name: string; at: number }>()
  let turns = 0
  let tokens: ActivationTokens | null = null
  let model: string | null = null
  let thinkingLevel: string | null = null
  let worktree: string | null = null
  let lastAt = 0
  let lastRole: "assistant" | "other" | null = null
  let lastStop: string | null = null
  let failedNote: string | null = null

  for (const raw of parsed.events) {
    const entry = record(raw as Record<string, unknown>)
    if (!entry) continue
    const at = timestampOf(entry)
    if (at) lastAt = Math.max(lastAt, at)
    if (entry.type === "session") {
      const cwd = entry.cwd
      if (typeof cwd === "string") worktree = cwd
      continue
    }
    const message = record(entry.message as Record<string, unknown>)
    if (!message) continue
    const role = message.role
    if (role === "assistant") {
      turns += 1
      lastRole = "assistant"
      lastStop = typeof message.stopReason === "string" ? message.stopReason : null
      if (typeof message.model === "string") model = message.model
      if (typeof message.thinkingLevel === "string") thinkingLevel = message.thinkingLevel
      const usage = record(message.usage as Record<string, unknown>)
      if (usage) {
        const n = (key: string): number => (typeof usage[key] === "number" ? (usage[key] as number) : 0)
        const sum: ActivationTokens = tokens ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
        tokens = {
          input: sum.input + n("input"),
          output: sum.output + n("output"),
          cacheRead: sum.cacheRead + n("cacheRead"),
          cacheWrite: sum.cacheWrite + n("cacheWrite"),
        }
      }
      if (lastStop === "error") {
        const detail = textOfContent(message.content).trim()
        failedNote = detail ? detail.slice(0, 160) : "last turn failed"
      }
      const content = Array.isArray(message.content) ? (message.content as unknown[]) : []
      for (const part of content) {
        const p = record(part as Record<string, unknown>)
        if (p?.type === "toolCall" && typeof p.id === "string" && typeof p.name === "string") {
          open.set(p.id, { name: p.name, at })
        }
      }
    } else if (role === "toolResult" && typeof message.toolCallId === "string") {
      open.delete(message.toolCallId)
      lastRole = "other"
    } else if (role === "user") {
      lastRole = "other"
    }
  }

  const ask = [...open.values()].find((call) => ASK_TOOLS[call.name])
  const phase: ActivationPhase = ask
    ? ASK_TOOLS[ask.name] === "escalation"
      ? "escalated"
      : "needs_reply"
    : lastRole === null
      ? "starting"
      : lastRole === "assistant" && lastStop === "error"
        ? "failed"
        : lastRole === "assistant" && (lastStop === "stop" || lastStop === null) && open.size === 0
          ? "settled"
          : "running"

  return {
    phase,
    askedAt: ask ? ask.at : null,
    askKind: ask ? ASK_TOOLS[ask.name] : null,
    lastActivityAt: lastAt || Date.now(),
    turns,
    tokens,
    model,
    thinkingLevel,
    worktree,
    failedNote,
  }
}

/** The project row: the dispatcher's facts, the transcript's shape, the runtime's precedence. */
/** Test seam: the shape a real child transcript reports, through the same parser (§3.4). */
export function shapeOfSessionFile(file: string) {
  return shapeOf(parseSessionFile(file))
}

/**
 * Test seam: what the ROW claims about a transcript, built through the same `toActivation` path the
 * 10 s poll takes. Both this row and `shapeOfSessionFile` read the same tail window, so the turn and
 * token numbers agree; the row adds what a window cannot show by itself — the worktree from the
 * header record, and the `partial` marker when the window stepped over a record or started past
 * byte 0 (XTRM-1225 review 6140806903).
 */
export function rowOfSessionFile(file: string) {
  const edge: Edge = {
    id: "act:seam", specialist: "executor", work: null, dispatchedAt: 0, order: 0,
    stopped: false, resumedAt: null, settled: null, ask: null, result: null,
  }
  const row = toActivation(edge, file)
  return { turns: row.turns, tokens: row.tokens, worktree: row.worktree, partial: row.partial === true }
}

function toActivation(edge: Edge, file: string | null): SpecialistActivation {
  let parsed: ParsedFile | null = null
  let worktree: string | null = null
  let headerPartial = false
  if (file) {
    try {
      // The tail window, not the whole file: this row is rebuilt by every discovery poll (see
      // `refreshSpecialists`), and a whole-file chunk larger than `THREADS_CACHE_BYTES` is not
      // retained, so it would be re-parsed from byte 0 on every pass — the hot-path work this PR
      // removes. Phase, model and the newest turns are all in the tail; the operator-opened detail
      // is the surface that must not drop rows, and it reads whole (`activationEvents`).
      parsed = parseSessionFile(file)
    } catch {
      parsed = null
    }
    // The header is a separate, bounded read: `cwd` lives only in the first record, which no tail
    // window holds, so a windowed parse reports the worktree as unknown (XTRM-1225 review
    // 6140428814, major). One 512 KiB read per version, retained beside the chunks.
    const header = readSessionHeader(file)
    worktree = header.worktree
    headerPartial = header.partial
  }
  const shape = parsed ? shapeOf(parsed) : null
  // The row's turn count and token spend come from the tail window, so on a transcript longer than
  // one window they are LOWER BOUNDS, not totals. The row carries that fact instead of printing
  // half a transcript's numbers plainly: the operator-opened detail reads whole, this row does not
  // (XTRM-1225 review 6140428814, major). A window that stepped over a record is partial too even
  // when it starts at byte 0: a record dropped at EOF leaves no trace in the window edge, so the
  // marker has to come from the read itself (XTRM-1225 review 6140806903, major 1).
  const partial = parsed
    ? (parsed.range?.start ?? 0) > 0 || parsed.skipped !== undefined || headerPartial
    : headerPartial

  let phase: ActivationPhase = shape?.phase ?? "starting"
  let askedAt = shape?.askedAt ?? null
  let askKind = shape?.askKind ?? null
  let failedNote = shape?.failedNote ?? null

  // The dispatcher's own facts outrank the transcript: a settlement wake is the runtime's word,
  // and the transcript can only guess at it (§3.5).
  if (edge.settled) {
    if (edge.settled.outcome === "failed") {
      phase = "failed"
      failedNote = edge.settled.error ?? failedNote ?? "last turn failed"
    } else if (!askedAt || edge.settled.at > (askedAt ?? 0)) {
      phase = "settled"
      askedAt = null
      askKind = null
    }
  }
  // A wake is a hint only: the transcript holds the open ask itself, and answered asks are closed
  // there (verified: the ask is an `ask_coordinator` call whose result arrives with the answer).
  if (!parsed && edge.ask && (askedAt === null || edge.ask.at > askedAt)) {
    if (!edge.settled || edge.ask.at > edge.settled.at) {
      phase = edge.ask.kind === "escalation" ? "escalated" : "needs_reply"
      askedAt = edge.ask.at
      askKind = edge.ask.kind
    }
  }
  if (edge.stopped) phase = "stopped"

  return {
    id: edge.id,
    specialist: edge.specialist,
    work: edge.work,
    phase,
    dispatchedAt: edge.dispatchedAt,
    lastActivityAt: Math.max(edge.dispatchedAt, shape?.lastActivityAt ?? edge.dispatchedAt),
    askedAt,
    askKind,
    sessionFile: file,
    sessionId: file ? sessionIdFromFile(file) : null,
    worktree: worktree ?? shape?.worktree ?? null,
    model: shape?.model ?? null,
    thinkingLevel: shape?.thinkingLevel ?? null,
    turns: shape?.turns ?? 0,
    tokens: shape?.tokens ?? null,
    partial,
    resultStatus: edge.settled ? edge.settled.outcome : edge.result,
    note: failedNote,
  }
}

/* ── the surface ──────────────────────────────────────────────────────────────────────────── */

export interface SpecialistsByPane {
  /** Keyed by agent instance; only panes with at least one activation appear. */
  byPane: Map<string, SpecialistActivation[]>
  /** The transcript each activation was read from, for the activation view. */
  files: Map<string, string>
}

function key(paneKey: string, activationId: string): string {
  return `${paneKey}\u0000${activationId}`
}

/**
 * The start time of the process that hosts a pane's activations, or null when `/proc` cannot answer.
 * A native activation lives in the dispatcher's own process — the Pi extension's activation host,
 * the Claude plugin's MCP server — so an activation dispatched before that process started cannot
 * still exist: it was disposed with the host it belonged to.
 */
const hostStartCache = new Map<number, number | null>()
export function hostStartOf(pid: number | null): number | null {
  if (!pid) return null
  const cached = hostStartCache.get(pid)
  if (cached !== undefined) return cached
  let start: number | null = null
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
    const fields = stat.slice(stat.lastIndexOf(") ") + 2).split(" ")
    const ticks = Number(fields[19])
    let boot = 0
    for (const line of readFileSync("/proc/stat", "utf8").split("\n")) {
      if (line.startsWith("btime ")) boot = Number(line.slice(6)) * 1000
    }
    if (boot && Number.isFinite(ticks)) start = boot + (ticks * 1000) / 100
  } catch {
    start = null
  }
  if (start === null) {
    // A pid whose process is gone keeps answering null; drop the entry so a reused pid is re-read.
    hostStartCache.delete(pid)
    return null
  }
  hostStartCache.set(pid, start)
  return start
}

/** Edges older than the process that now hosts the pane cannot be live: their host is gone. */
const HOST_SLACK_MS = 5_000

/**
 * Rebuild every pane's activation list from the transcripts. Called from discovery, so it runs on
 * the same 10 s poll; settled activations cost one stat each (§6).
 */
export function refreshSpecialists(
  agents: ViewerAgent[],
  options: { hostStart?: (agent: ViewerAgent) => number | null } = {},
): SpecialistsByPane {
  const hostStart = options.hostStart ?? ((agent: ViewerAgent) => hostStartOf(agent.piPid ?? agent.panePid))
  const claimed = new Set<string>()
  const byPane = new Map<string, SpecialistActivation[]>()
  const files = new Map<string, string>()
  const instances = agents.map((agent) => ({ agent, paneKey: agentInstanceKey(agent) }))

  // Attribution runs over every pane before any state is derived, so two dispatchers cannot claim
  // the same activation transcript.
  const assigned = new Map<string, string | null>()
  for (const { agent, paneKey } of instances) {
    const start = hostStart(agent)
    const edges = scanDispatcher(agent, paneKey)
    if (start !== null) {
      const state = paneState(paneKey)
      for (const edge of [...edges.values()]) {
        if ((edge.resumedAt ?? edge.dispatchedAt) < start - HOST_SLACK_MS) edges.delete(edge.id)
      }
      for (const row of [...state.rows.values()]) if (!state.edges.has(row.activationId)) state.rows.delete(row.id)
    }
    for (const edge of edges.values()) {
      const activationKey = key(paneKey, edge.id)
      if (assigned.has(activationKey)) continue
      assigned.set(activationKey, edge.stopped ? null : assignTranscript(edge, agent, claimed))
    }
  }

  for (const { paneKey } of instances) {
    const state = paneState(paneKey)
    const rows: SpecialistActivation[] = []
    const all: SpecialistActivation[] = []
    for (const edge of state.edges.values()) {
      const activationKey = key(paneKey, edge.id)
      const file = assigned.get(activationKey) ?? null
      const row = toActivation(edge, file)
      if (file) {
        state.files.set(edge.id, file)
        files.set(activationKey, file)
      }
      all.push(row)
      // Only live and blocked activations keep a row (operator ruling, 2026-11-29): a settled
      // activation has finished its work and a stopped one was disposed. Same filter as the client.
      if (nestedActivations([row]).length === 0) continue
      rows.push(row)
    }
    state.all = orderActivations(all)
    state.view = orderActivations(rows)
    if (state.view.length) byPane.set(paneKey, state.view)
  }

  return { byPane, files }
}

/** One activation and its transcript, for the read-only activation view (§5.6). */
export function activationOf(agent: AgentInstance, activationId: string): { activation: SpecialistActivation; file: string | null } | null {
  const state = panes.get(agentInstanceKey(agent))
  if (!state) return null
  // The visibility rule hides a settled row from the tree, but an open view must still answer for it:
  // that is exactly the activation an operator resumes or retries.
  const row = state.all.find((candidate) => candidate.id === activationId) ?? state.view.find((candidate) => candidate.id === activationId)
  if (!row) return null
  return { activation: row, file: state.files.get(activationId) ?? null }
}

/**
 * The activation's own transcript, normalized for the read-only view (§5.6). The activation
 * transcript is an ordinary Pi session file, so the same parser and normalizer serve it: nothing
 * about the runtime's transcript format is re-implemented here.
 */
export function activationEvents(file: string, activation: SpecialistActivation): ViewerEvent[] {
  let parsed: ParsedFile
  try {
    // The whole activation transcript: this is an operator-opened detail view, not a poll, and the
    // pre-window behaviour was the whole file. Giving `ActivationPayload` a `hasEarlier` story would
    // add a paging surface to a single-request panel; reading the file is the smaller change and it
    // drops nothing. The read is charged to the shared ledger, so it cannot grow unbounded (XTRM-1225
    // review, B2).
    parsed = parseSessionFile(file, undefined, { whole: true })
  } catch {
    return []
  }
  const base = { id: activation.id, name: activation.specialist }
  return parsed.events.map((raw, index) => {
    const id = typeof raw.id === "string" ? raw.id : null
    const onBranch = id ? parsed.branchIds.has(id) : true
    return normalizeEvent(raw, base, index, onBranch, { raw: false })
  })
}

/** An activation whose last event is not a closure: its newest row is the live line (§4.2). */
function liveEdge(edge: Edge | undefined): boolean {
  return Boolean(edge && !edge.stopped && !edge.settled && !edge.ask && !edge.result)
}

/**
 * The pane's lifecycle rows, oldest first, with the pane's own name as the addressee and the
 * live flag on the newest row of a running activation. Rows whose activation the pane no longer
 * holds (its host is gone) are dropped.
 */
export function specialistEventRows(agent: AgentInstance): SpecialistEventRow[] {
  const state = panes.get(agentInstanceKey(agent))
  if (!state) return []
  const rows = [...state.rows.values()]
    .filter((row) => state.edges.has(row.activationId))
    .sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const newest = new Map<string, string>()
  for (const row of rows) newest.set(row.activationId, row.id)
  return rows.map((row) => ({
    ...row,
    paneId: agent.paneId,
    dispatcher: state.dispatcher,
    live: newest.get(row.activationId) === row.id && liveEdge(state.edges.get(row.activationId)),
  }))
}

/** Every lifecycle row for these panes, in time order: the thread payload's `specialists`. */
export function specialistEventsFor(agents: readonly AgentInstance[]): SpecialistEventRow[] {
  return agents
    .flatMap(specialistEventRows)
    .sort((a, b) => a.at - b.at || (a.paneId < b.paneId ? -1 : a.paneId > b.paneId ? 1 : 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

/** Test seam: forget every cursor, so a test can rewrite a transcript from the start. */
/** Reads a transcript's entries into edges without touching the disk: the test seam for the join. */
export function scanTranscript(entries: Record<string, unknown>[], provider: "pi" | "claude"): Edge[] {
  const scan = freshScan()
  for (const entry of entries) ingest(scan, entry, provider)
  return [...scan.edges.values()]
}

/** Reads a transcript's entries into lifecycle rows without touching the disk: the row test seam. */
export function scanTranscriptRows(entries: Record<string, unknown>[], provider: "pi" | "claude"): SpecialistEventRow[] {
  const scan = freshScan()
  for (const entry of entries) ingest(scan, entry, provider)
  return [...scan.rows.values()].sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

export function resetSpecialists(): void {
  scans.clear()
  panes.clear()
  indexBySlug = new Map()
  indexAt = 0
}

