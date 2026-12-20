import { execFile } from "node:child_process"
import { existsSync, realpathSync, statSync } from "node:fs"
import { userInfo } from "node:os"
import { createHash } from "node:crypto"
import { gzip } from "node:zlib"
import { promisify } from "node:util"
import type { IncomingMessage, ServerResponse } from "node:http"

import type {
  ActivationPayload,
  SessionsPayload,
  ThreadMeta,
  ThreadPayload,
  ViewerAgent,
  ViewerEvent,
  ViewerSession,
} from "../src/shared/types.ts"
import { streamSessionKey, type StreamThread, type ThreadsHost } from "../src/shared/host-stream.ts"
import { chainRun, chainStepTranscript, listChainRuns } from "./chain.ts"
import { normalizeClaudeEvent, parseClaudeFile } from "./claude.ts"
import { discoverAsync, LOCAL_HOST_ID, type Discovery } from "./discover.ts"
import { applyIntercomResults, intercomPairKey } from "./intercom.ts"
import { normalizeEvent, parseSessionFile, pruneFileCaches } from "./session.ts"
import { activationEvents, activationOf } from "./specialists.ts"
import { ACTION_TIMEOUT_MS, actionForPid, controlHostForPid, hostPidOf } from "./specialists-control.ts"
import { stopPlan } from "./stop.ts"
import { answerPlan } from "./permission-answer.ts"
import { capturePane, detectPermissionPrompt, paneCaptureSpawns, setPaneWatchOwnsReads, watchPanePrompts } from "./attention.ts"
import { noteViewed } from "./system-activity.ts"
import { cachedThread, eventSeq, pruneCaches, releaseIdleThreadCaches, threadCacheKey } from "./thread-cache.ts"
import { observe, previousRange, retain, retained, stageStats, timed, transcriptStats } from "./transcripts.ts"
import { cpuSnapshot, elapsedCpu, measureCpu, recordCpu, spawnSnapshot } from "./telemetry.ts"
import { flattenMessage, hostVerdict, writeVerdict } from "./guard.ts"
import { HostStreams, type StreamProjection } from "./host-stream.ts"
import { audit } from "./audit.ts"
import { auditArgv, launchEnv, launchPlan, parsePlacement, readOutcome } from "./launch.ts"
import { auditMoveArgv, landed, movePlan, PANE_FORMAT, parsePanes, runMove, type MoveRequest, type TmuxRun } from "./move.ts"
import { isIssueRef, isProjectId, issueByRef, issues, liveWindows, mainRootOf, projects, referenceIssue, referencePull, inspectorIssueLinks, inspectorIssueDetail, inspectorPullDetail, rootOfCommonDir, topology } from "./pickers.ts"
import { githubRepoOf } from "./repo.ts"
import { ISSUE, JIRA, pullTarget, REPO } from "../src/lib/reference-syntax.ts"
import { TMUX_SOCKET, TMUX_SOCKETS, tmuxArgs } from "./tmux.ts"
import {
  auditGitArgv,
  closeState,
  commitPushSteps,
  finishCommand,
  GIT_DIRS_ARGV,
  commonDirOf,
  isLinkedWorktree,
  DEFAULT_REFS_ARGV,
  discardSteps,
  gitArgv,
  HIDDEN_ARGV,
  noUpstreamArgv,
  parseHidden,
  parseAction,
  parseStatus,
  readRelease,
  releaseActor,
  releaseExemptsHidden,
  PANE_PIDS_FORMAT,
  panePids,
  releaseArgv,
  retryArgv,
  shouldKillPane,
  STATUS_ARGV,
  unhidePlan,
} from "./worktree.ts"
import { dropKeptTree, keptTree, recordKeptTree, type KeptTree } from "./kept-trees.ts"
import { closeBlocked, NO_WORKTREE_CODE, type KeptWorktreeStatus, type WorktreeActionAnswer, type WorktreeStatus } from "../src/shared/worktree.ts"

/** Test seam: the close dialog's kept-tree records live in server/kept-trees.ts. */
export { resetKeptTrees } from "./kept-trees.ts"

const MAX_TEXT = 20_000
const MAX_BODY = 64 * 1024
const permissionWrites = new Set<string>()
let jiraReferenceMiddleware: ReturnType<typeof import("../../xtrm-app/server/jira-api.ts").createJiraMiddleware> | undefined

/** The action deadline, overridable in tests only (`overrideActionTimeout`). */
let actionTimeout = ACTION_TIMEOUT_MS

/** The only message a 500 body carries; the detail stays in the server log (XTRM-1116, PR #512 review). */
export const INTERNAL_ERROR = "internal error"

const gzipAsync = promisify(gzip)
const execFileAsync = promisify(execFile)

/** Responses under this size are sent as they are; gzip would cost more than it saves. */
const GZIP_MIN = 1024

function wantsGzip(req: IncomingMessage): boolean {
  return /\bgzip\b/.test(req.headers["accept-encoding"] ?? "")
}

function sendBody(res: ServerResponse, status: number, payload: string, gz: Buffer | null): void {
  res.statusCode = status
  res.setHeader("content-type", "application/json; charset=utf-8")
  res.setHeader("cache-control", "no-store")
  res.setHeader("vary", "accept-encoding")
  if (gz) {
    res.setHeader("content-encoding", "gzip")
    res.end(gz)
    return
  }
  res.end(payload)
}

/**
 * Refuse a write that did not come from this machine's own viewer (XTRM-1109). 403, never 400: the
 * caller learns that writing is not permitted, not that its body was malformed.
 */
function requireWrite(req: IncomingMessage): void {
  const verdict = writeVerdict(req.headers)
  if (!verdict.ok) {
    // One line, with the reason, so an operator can tell a hostile page from a broken client.
    console.warn(`[threads] write refused: ${verdict.reason}`)
    throw new ApiError(403, verdict.reason)
  }
  const query = new URL(req.url ?? "/", "http://localhost").searchParams
  if (WRITE_LOCATION_FIELDS.some((field) => query.has(field))) {
    throw new ApiError(403, "This action only accepts targets on the default tmux socket.")
  }
}

const WRITE_LOCATION_FIELDS = ["h", "t", "host", "tmuxServer", "socket", "socketPath", "agentKey"]

function parseWriteBody(raw: string, extra?: { code: string }): unknown {
  let body: unknown
  try {
    body = JSON.parse(raw)
  } catch {
    throw new ApiError(400, "invalid JSON body", extra)
  }
  if (typeof body === "object" && body !== null && WRITE_LOCATION_FIELDS.some((field) => Object.hasOwn(body, field))) {
    throw new ApiError(403, "This action only accepts targets on the default tmux socket.")
  }
  return body
}

async function sendJson(req: IncomingMessage, res: ServerResponse, status: number, body: unknown): Promise<void> {
  const payload = timed("serialise", () => JSON.stringify(body))
  // The thread payload is repetitive JSON; gzip cuts it by roughly 5x on the wire.
  const gz = payload.length > GZIP_MIN && wantsGzip(req) ? await gzipAsync(payload) : null
  sendBody(res, status, payload, gz)
}

interface Frame {
  json: string
  gz: Promise<Buffer> | null
}

/** Charge both representations to the transcript budget; do not retain historical responses. */
async function sendThread(req: IncomingMessage, res: ServerResponse, key: string | null, body: () => unknown): Promise<void> {
  let frame = key === null ? undefined : retained<Frame>(key)
  if (!frame) {
    frame = { json: timed("serialise", () => JSON.stringify(body())), gz: null }
    if (key !== null) retain(key, frame, 256 + key.length * 2 + frame.json.length * 5)
  }
  let gz: Buffer | null = null
  if (frame.json.length > GZIP_MIN && wantsGzip(req)) {
    frame.gz ??= gzipAsync(frame.json)
    try {
      gz = await frame.gz
    } catch (error) {
      frame.gz = null
      throw error
    }
  }
  sendBody(res, 200, frame.json, gz)
}

class ApiError extends Error {
  status: number
  /** Extra fields for the JSON body beside `error` (Retry close's `finish`). */
  extra: Record<string, string>

  constructor(status: number, message: string, extra: Record<string, string> = {}) {
    super(message)
    this.status = status
    this.extra = extra
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on("data", (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(new ApiError(413, "request body too large"))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    req.on("error", reject)
  })
}

function versionOf(session: ViewerSession): string {
  const parts = session.agents.map(
    (agent) => [agent.key ?? agent.paneId, agent.sessionFile, agent.modifiedAt, agent.eventCount],
  )
  return createHash("sha1").update(JSON.stringify([threadCacheKey(session), parts])).digest("hex").slice(0, 16)
}

function isFinal(event: ViewerEvent): boolean {
  if (event.kind !== "assistant") return false
  return !event.parts?.some((part) => part.type === "tool-call")
}

/**
 * Bulk payloads carry summaries only. Full text, tool input/output, thinking, and raw
 * JSON are fetched per event when a row is expanded.
 */
function lite(event: ViewerEvent, scope: "branch" | "all"): ViewerEvent {
  const base: ViewerEvent = {
    id: event.id,
    agentId: event.agentId,
    agentName: event.agentName,
    seq: event.seq,
    ...(event.chunkEnd === undefined ? {} : { chunkEnd: event.chunkEnd }),
    at: event.at,
    kind: event.kind,
    role: event.role,
    onBranch: event.onBranch,
    summary: event.summary,
  }
  if (event.isError) base.isError = true
  if (event.queued) base.queued = true
  if (event.effect) base.effect = event.effect
  if (event.overflow) base.overflow = true

  // The inspection view renders summaries only; every body is fetched on expand.
  if (scope === "all") {
    if (event.kind === "intercom" && event.intercom) {
      // Normalize before the display cut, and keep a hash so a shared 160-char prefix
      // cannot pair two different messages.
      const body = event.intercom.body.replace(/\s+/g, " ").trim()
      base.intercom = {
        ...event.intercom,
        body: body.slice(0, 160),
        pairKey: intercomPairKey(event.intercom.body),
      }
    }
    return base
  }

  switch (event.kind) {
    case "user":
      return { ...base, text: event.text }
    case "intercom":
      return {
        ...base,
        intercom: event.intercom,
        ...(event.intercoms?.length ? { intercoms: event.intercoms } : {}),
      }
    case "assistant": {
      const intercoms = scope === "branch" && event.intercoms ? { intercoms: event.intercoms } : {}
      if (isFinal(event)) {
        // The turn renders text; parts would duplicate it and are only needed on expand.
        return { ...base, stopReason: event.stopReason, text: event.text, ...intercoms }
      }
      return {
        ...base,
        stopReason: event.stopReason,
        ...intercoms,
        parts: event.parts?.map((part) =>
          part.type === "thinking"
            ? { type: "thinking", text: part.text?.slice(0, 160), truncated: true }
            : part.type === "tool-call"
              ? {
                  type: "tool-call",
                  toolName: part.toolName,
                  toolCallId: part.toolCallId,
                  summary: part.summary,
                }
              : part,
        ),
      }
    }

    case "tool-result":
      return {
        ...base,
        toolName: event.toolName,
        toolCallId: event.toolCallId,
        isError: event.isError,
      }
    case "bash":
      return { ...base, toolName: event.toolName, isError: event.isError }
    case "notice":
    case "compaction":
      return { ...base, text: event.text }
    default:
      return base
  }
}

/** Pick the transcript parser and event normalizer for the agent's runtime. */
function readerFor(agent: ViewerAgent): {
  parse: typeof parseSessionFile
  normalize: typeof normalizeEvent
} {
  return agent.provider === "claude"
    ? { parse: parseClaudeFile, normalize: normalizeClaudeEvent }
    : { parse: parseSessionFile, normalize: normalizeEvent }
}

/**
 * `lite` is pure per event object; unchanged events keep their object across polls, so the summary is
 * reused. The copy is charged to the ledger through `eventCost` (thread-cache.ts), and the WeakMap
 * holds it no longer than the event it shadows (XTRM-1225 review, L1).
 */
const liteMemo = { branch: new WeakMap<ViewerEvent, ViewerEvent>(), all: new WeakMap<ViewerEvent, ViewerEvent>() }

function liteOf(event: ViewerEvent, scope: "branch" | "all"): ViewerEvent {
  const memo = liteMemo[scope]
  let value = memo.get(event)
  if (!value) {
    value = lite(event, scope)
    memo.set(event, value)
  }
  return value
}

/**
 * The agents of the requested pane (`p=%N`) or window (`w=@N`, or a window index): the client's
 * `agentsInScope`, applied to the session snapshot. No parameter means the whole session (null).
 * A scope that matches nothing is an empty list, which the cache answers with an empty thread.
 */
export function scopeAgentIds(session: ViewerSession, window: string | null, pane: string | null): string[] | null {
  if (pane !== null && pane !== "") {
    if (!/^%\d+$/.test(pane)) throw new ApiError(400, "invalid pane id")
    return session.agents.filter((agent) => agent.paneId === pane).map((agent) => agent.id)
  }
  if (window !== null && window !== "") {
    const byId = /^@\d+$/.test(window)
    if (!byId && !/^\d+$/.test(window)) throw new ApiError(400, "invalid window id")
    return session.agents
      .filter((agent) => agent.paneId && (byId ? agent.windowId === window : agent.windowIndex === Number(window)))
      .map((agent) => agent.id)
  }
  return null
}

function threadOf(
  session: ViewerSession,
  scope: "branch" | "all",
  query: {
    limit?: number
    before?: number | string | null
    since?: number | null
    revision?: string | null
    agentIds?: readonly string[] | null
  },
): ThreadPayload {
  // Only what a viewer reads starts background GitHub reads for its PR events (XTRM-1365).
  noteViewed(session, query.agentIds ?? null)
  return cachedThread(
    { ...session, version: versionOf(session) },
    { scope, ...query },
  )
}

/**
 * Discovery (tmux, ps, /proc, transcript stats) runs on a timer, off the request path. A request
 * reads the last snapshot; only the very first one waits. The timer runs while the viewer is in
 * use and stops after a minute without a request, so an idle server does no work.
 */
export const DISCOVERY_INTERVAL_MS = 2_000
const DISCOVERY_IDLE_MS = 60_000
const DISCOVERY_STALE_MS = 6_000
/**
 * A session cache a viewer asked for keeps its normalized projections for this grace, then releases
 * them (XTRM-1260). The raw transcript window is charged to its own ledger and stays, so the next
 * request rebuilds from the retained window instead of re-reading the file.
 */
const PROJECTION_IDLE_MS = (() => {
  const raw = Number(process.env.THREADS_IDLE_RELEASE_MS)
  return Number.isFinite(raw) && raw >= 0 ? raw : 300_000
})()

let snapshot: Discovery | null = null
let snapshotAt = 0
/** A seeded snapshot stands in for tmux: neither the timer nor a stale read may replace it with real panes. */
let seeded = false
let refreshing: Promise<Discovery> | null = null
let discoveryTimer: ReturnType<typeof setTimeout> | null = null
let lastRequestAt = 0
const hostStreams = new HostStreams<Discovery>(() => { lastRequestAt = Date.now() })

function sessionsPayload(found: Discovery): SessionsPayload {
  return {
    sessions: found.sessions,
    localHostId: LOCAL_HOST_ID,
    parentPanes: found.parentPanes,
    capturedAt: snapshotAt,
    error: found.stale ? "Showing the last successful discovery." : found.error,
  }
}

/**
 * A pass that finds the same session keeps that session's capture time. `capturedAt` is part of the
 * thread frame key, so stamping every pass re-keyed every frame: the ledger filled with dead
 * projections and evicted the live transcript chunks it exists to keep (XTRM-1225 review, M1).
 * Freshness of the snapshot itself is `/api/health`'s `snapshotAgeMs`, which is a clock, not a key.
 */
export function carryCapturedAt(previous: Discovery | null, found: Discovery): Discovery {
  if (!previous) return found
  const before = new Map(previous.sessions.map((session) => [threadCacheKey(session), session]))
  for (const session of found.sessions) {
    const earlier = before.get(threadCacheKey(session))
    if (earlier &&
        JSON.stringify(earlier.agents) === JSON.stringify(session.agents)) {
      session.capturedAt = earlier.capturedAt
    }
  }
  return found
}

/** One discovery at a time; concurrent callers share it. */
export function refreshDiscovery(): Promise<Discovery> {
  if (refreshing) return refreshing
  const started = performance.now()
  const cpuBefore = process.cpuUsage()
  refreshing = discoverAsync()
    .then((found) => {
      carryCapturedAt(snapshot, found)
      snapshot = found
      snapshotAt = Date.now()
      // Keep both caches proportional to what is actually running (XTRM-1109, PR #512 review, Low).
      pruneCaches(found.sessions)
      // Projections nobody has asked for in a while leave memory while the raw windows stay (XTRM-1260).
      releaseIdleThreadCaches(Date.now(), PROJECTION_IDLE_MS)
      pruneFileCaches(
        new Set(
          found.sessions.flatMap((session) =>
            session.agents.map((agent) => agent.sessionFile).filter((file): file is string => Boolean(file)),
          ),
        ),
      )
      hostStreams.publish(sessionsPayload(found), found)
      return found
    })
    // The whole refresh, not only the scan: the pruning and the frame that follows it are part of what a
    // warm window costs, so they land on the same label.
    .finally(() => recordCpu("discovery", elapsedCpu(cpuBefore)))
    .catch((error: unknown): Discovery => {
      // Discovery itself failing (tmux gone, /proc empty) keeps the last good picture: a viewer that
      // shows the previous snapshot is better than one that answers 500 until tmux returns (XTRM-1109).
      if (!snapshot) throw error
      console.warn("[threads] discovery failed, keeping the last snapshot", error instanceof Error ? error.message : error)
      const stale: Discovery = { ...snapshot, stale: true }
      hostStreams.publish(sessionsPayload(stale), stale)
      return stale
    })
    .finally(() => {
      observe("discovery", started)
      refreshing = null
    })
  return refreshing
}

function scheduleDiscovery(): void {
  if (discoveryTimer) return
  discoveryTimer = setTimeout(() => {
    discoveryTimer = null
    if (!hostStreams.size && Date.now() - lastRequestAt > DISCOVERY_IDLE_MS) {
      // Nothing is watching and nothing has asked for a minute: keep no projections resident.
      releaseIdleThreadCaches(Date.now(), 0)
      return
    }
    void refreshDiscovery()
      .catch(() => undefined)
      .finally(scheduleDiscovery)
  }, DISCOVERY_INTERVAL_MS)
  discoveryTimer.unref()
}

/**
 * The pane watch (XTRM-1142 gate 3): while someone is watching, permission dialogs are read on
 * their own tick, from the screens tmux says moved, and a dialog that appears or closes wakes
 * discovery at once. Without a viewer the discovery pass keeps the old path, so an idle server
 * spawns no pane reads. `ATTENTION_WATCH_MS` tunes the tick.
 *
 * 1500 ms is the measured compromise, not a guess, and it does not clear the CPU budget on every
 * run. Every tick costs one `tmux list-panes` per socket: at 800 ms the warm discovery gate measured
 * 6.00-6.20 % of a core at 15 agents. Ten runs at 1500 ms on load 1-3 measured 3.84, 4.58, 4.76,
 * 4.84, 4.84, 4.93, 5.04, 5.24, 5.38 and 5.42 % including children and the tmux daemon, against a
 * 5 % budget (XTRM-1142 predicate 1): a median of 4.88 % that straddles the line, so the predicate
 * is UNMET as a guarantee. Doing better needs one tick to own both the inventory and the activity
 * clock instead of two spawns per second, which is XTRM-1263. The dialog still arrives inside the
 * 2000 ms p95 predicate: 32 samples at 1500 ms gave p50 1069, p95 1543, max 1618 ms, none missed,
 * one capture per prompt (predicate 3). Below ~1200 ms the CPU budget breaks; above ~1700 ms the
 * latency budget starts to.
 */
export const PANE_WATCH_MS = (() => {
  const raw = Number(process.env.ATTENTION_WATCH_MS)
  return Number.isFinite(raw) && raw >= 100 ? raw : 1_500
})()

let paneWatchTimer: ReturnType<typeof setTimeout> | null = null

function watching(): boolean {
  return hostStreams.size > 0 || Date.now() - lastRequestAt < DISCOVERY_IDLE_MS
}

function schedulePaneWatch(): void {
  if (paneWatchTimer) return
  paneWatchTimer = setTimeout(() => {
    paneWatchTimer = null
    void paneWatchTick()
      .catch(() => undefined)
      .finally(schedulePaneWatch)
  }, PANE_WATCH_MS)
  paneWatchTimer.unref()
}

/** What the watch itself costs, so gate 3 can be argued with counters and not only percentages. */
const watchStats = { ticks: 0, refreshes: 0, lastMs: 0, maxMs: 0 }

async function paneWatchTick(): Promise<void> {
  const found = snapshot
  if (!found || seeded || !watching()) {
    setPaneWatchOwnsReads(false)
    return
  }
  setPaneWatchOwnsReads(true)
  const started = performance.now()
  watchStats.ticks += 1
  const changed = await measureCpu("watch", () =>
    watchPanePrompts(found.sessions.flatMap((session) => session.agents)),
  )
  watchStats.lastMs = performance.now() - started
  watchStats.maxMs = Math.max(watchStats.maxMs, watchStats.lastMs)
  if (changed) {
    watchStats.refreshes += 1
    await refreshDiscovery().catch(() => undefined)
  }
}

async function currentDiscovery(): Promise<Discovery> {
  lastRequestAt = Date.now()
  if (seeded && snapshot) return snapshot
  scheduleDiscovery()
  schedulePaneWatch()
  // The timer keeps the snapshot a few seconds old at most; after an idle stop it may be older.
  if (!snapshot || Date.now() - snapshotAt > DISCOVERY_STALE_MS) return refreshDiscovery()
  return snapshot
}

/**
 * Test hook: answer the write routes from this discovery instead of a fresh refresh. The write routes
 * check a live picture on purpose, so an HTTP test cannot seed the timer snapshot and still see them
 * succeed; this seam keeps that check in production while letting a test hold the pane list
 * (XTRM-1109). Only code inside this process can set it.
 */
let writeDiscoveryOverride: (() => Promise<Discovery>) | null = null

export function overrideWriteDiscovery(source: (() => Promise<Discovery>) | null): void {
  writeDiscoveryOverride = source
}

function isDefaultSocket(session: ViewerSession): boolean {
  return session.defaultSocket ?? (session.tmuxServer === undefined || session.tmuxServer === TMUX_SOCKET)
}

async function writeDiscovery(): Promise<Discovery> {
  const found = await (writeDiscoveryOverride ? writeDiscoveryOverride() : refreshDiscovery())
  if (found.stale) throw new ApiError(503, "Unable to verify the current tmux panes.")
  return { ...found, sessions: found.sessions.filter(isDefaultSocket) }
}

function requireWriteGeneration(record: Record<string, unknown>, session: ViewerSession, paneId: string): void {
  const agent = session.agents.find((entry) => entry.paneId === paneId)
  if ((record.generation !== undefined && record.generation !== (session.generation ?? session.serverId)) ||
      (record.panePid !== undefined && record.panePid !== agent?.panePid)) {
    throw new ApiError(409, "The tmux pane changed. Reload the thread.")
  }
}

/** Test hook: the snapshot the poll is answering from. */
export function currentSnapshot(): Discovery | null {
  return snapshot
}

/** Test hook: serve this discovery as the snapshot, with no tmux. */
export function seedDiscovery(found: Discovery): void {
  snapshot = found
  snapshotAt = Date.now()
  seeded = true
  // A seeded run must not also poll tmux behind the test's back.
  if (discoveryTimer) clearTimeout(discoveryTimer)
  discoveryTimer = null
  hostStreams.publish(sessionsPayload(found), found)
}

/** Test hook: forget the snapshot and stop the timer. */
export function resetDiscovery(): void {
  hostStreams.reset()
  snapshot = null
  snapshotAt = 0
  seeded = false
  if (discoveryTimer) clearTimeout(discoveryTimer)
  discoveryTimer = null
  lastRequestAt = 0
}

function readSessions(url: URL, found: Discovery): ViewerSession[] {
  const host = url.searchParams.get("h")
  const socket = url.searchParams.get("t")
  if (host !== null && host !== LOCAL_HOST_ID) throw new ApiError(404, "Threads does not serve the requested host")
  return found.sessions.filter((session) => socket === null ? isDefaultSocket(session) : session.tmuxServer === socket)
}

function requireGeneration(url: URL, session: ViewerSession): void {
  const generation = url.searchParams.get("generation")
  if (generation !== null && generation !== (session.generation ?? session.serverId)) throw new ApiError(409, "The tmux server changed. Reload the thread.")
}

function selectSession(url: URL, found: Discovery): ViewerSession {
  const name = url.searchParams.get("session")
  const sessions = readSessions(url, found)
  if (!found.sessions.length) {
    throw new ApiError(404, found.error || "no tmux session with a running pi or claude pane found")
  }
  const session = name
    ? sessions.find((entry) => entry.name === name)
    : (sessions.find((entry) => entry.name === "xx") ?? sessions[0])
  if (!session) throw new ApiError(404, `tmux session ${name} has no running pi or claude pane`)
  return session
}

function streamProjection(url: URL): StreamProjection<Discovery> {
  const scope = url.searchParams.get("scope") === "all" ? "all" : "branch"
  const pane = url.searchParams.get("p")
  const window = url.searchParams.get("w")
  const resumeValue = url.searchParams.get("since")
  const resumeCursor = resumeValue === null || resumeValue === "" ? Number.NaN : Number(resumeValue)
  let revision = url.searchParams.get("revision")
  let cursor: number | null = revision && Number.isSafeInteger(resumeCursor) && resumeCursor >= 0 ? resumeCursor : null
  let lastMetadata: string | null = null
  let lastUnavailable: string | null = null

  return (picture, send) => {
    if (picture.stale) return
    try {
      const session = selectSession(url, picture)
      const agentIds = scopeAgentIds(session, window, pane)
      const first = cursor === null
      const payload = threadOf(session, scope, { since: cursor, revision, agentIds })
      cursor = payload.cursor
      revision = payload.revision
      lastUnavailable = null
      const metadata = JSON.stringify([payload.capturedAt, payload.version, payload.specialists, payload.skipped])
      if (payload.unchanged && !payload.reset && metadata === lastMetadata) return
      lastMetadata = metadata
      const { agents: _agents, ...rest } = payload
      const frame: StreamThread = {
        ...rest, sessionKey: streamSessionKey(session), full: first || Boolean(payload.reset),
        events: payload.events.map((event) => liteOf(event, scope)),
      }
      send("thread", frame)
    } catch (error) {
      if (!(error instanceof ApiError)) throw error
      if (error.message !== lastUnavailable) send("thread-unavailable", { error: error.message })
      lastUnavailable = error.message
      cursor = null
      revision = null
      lastMetadata = null
    }
  }
}

export function detailOf(agent: ViewerAgent, seq: number, chunkEnd?: number): ViewerEvent {
  if (!agent.sessionFile) throw new ApiError(404, "agent has no session file")
  const reader = readerFor(agent)
  let parsed: ReturnType<typeof reader.parse>
  try {
    parsed = reader.parse(agent.sessionFile, chunkEnd === undefined ? undefined : previousRange(chunkEnd))
  } catch (error) {
    // The file went away or turned unreadable under us: answer for this one event instead of failing
    // the whole route (XTRM-1109, PR #512 review).
    console.warn(
      `[threads] transcript unreadable for event detail: ${agent.sessionFile}`,
      error instanceof Error ? error.message : error,
    )
    throw new ApiError(404, "transcript is not readable right now")
  }
  const index = parsed.positions ? parsed.positions.findIndex((_, i) => eventSeq(parsed, i) === seq) : seq
  const raw = parsed.events[index]
  if (!raw) throw new ApiError(404, `event ${seq} not found`)
  const onBranch = typeof raw.id !== "string" || parsed.branchIds.has(raw.id)
  const event = reader.normalize(raw, agent, seq, onBranch)
  if ((!event.intercom && !event.intercoms?.length) || index === parsed.events.length - 1) return event
  const results = parsed.events.slice(index + 1).flatMap((record, offset) => {
    const message = record.message as { role?: unknown } | undefined
    return message?.role === "toolResult" ? [reader.normalize(record, agent, eventSeq(parsed, index + offset + 1), false, { raw: false })] : []
  })
  return applyIntercomResults([event, ...results])[0]
}


async function route(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://localhost")
  if (!url.pathname.startsWith("/api/")) return false
  const method = req.method ?? "GET"

  if (url.pathname === "/api/health" && method === "GET") {
    await sendJson(req, res, 200, {
      ok: true,
      pid: process.pid,
      rss: process.memoryUsage.rss(),
      capturePaneSpawns: paneCaptureSpawns(),
      paneWatch: {
        intervalMs: PANE_WATCH_MS,
        ticks: watchStats.ticks,
        refreshes: watchStats.refreshes,
        lastMs: Math.round(watchStats.lastMs * 10) / 10,
        maxMs: Math.round(watchStats.maxMs * 10) / 10,
      },
      // Where the process spends its own CPU, so the warm-discovery budget is arguable without a quiet
      // host: two snapshots and a subtraction attribute the time to discovery, the pane watch, or the
      // rest of the request path (XTRM-1142 predicate 1).
      cpu: cpuSnapshot(),
      // External commands per label since start: a warm budget is mostly spent here, not in JS.
      spawns: spawnSnapshot(),
      // A configured peer whose server is down is a state, not an absence of agents (PR #551 review 7).
      sockets: {
        configured: TMUX_SOCKETS.length,
        failed: snapshot?.socketErrors ?? {},
      },
      // Measured, not inferred: the RSS gate is only actionable when the heap behind it is visible.
      memory: (() => {
        const usage = process.memoryUsage()
        return { heapUsed: usage.heapUsed, heapTotal: usage.heapTotal, external: usage.external, arrayBuffers: usage.arrayBuffers }
      })(),
      // How old the picture behind the poll is. `capturedAt` is stable while the content is, so this
      // is the field that tells an operator the server is still discovering (XTRM-1225 review, M1).
      snapshotAgeMs: snapshot ? Date.now() - snapshotAt : null,
      streams: hostStreams.size,
      cache: transcriptStats(),
      stages: stageStats(),
    })
    return true
  }

  if (url.pathname === "/api/host" && method === "GET") {
    const host: ThreadsHost = { id: LOCAL_HOST_ID, protocol: 1, status: "ready", sockets: TMUX_SOCKETS }
    await sendJson(req, res, 200, host)
    return true
  }

  if (url.pathname === "/api/stream" && method === "GET") {
    readSessions(url, { sessions: [] })
    const viewer = url.searchParams.get("viewer")
    if (viewer !== null && !/^[a-zA-Z0-9_-]{1,80}$/.test(viewer)) throw new ApiError(400, "invalid viewer id")
    if (!hostStreams.canOpen(viewer)) throw new ApiError(503, "too many Threads streams")
    const found = await currentDiscovery()
    if (res.destroyed) return true
    if (!hostStreams.canOpen(viewer)) throw new ApiError(503, "too many Threads streams")
    const project = url.searchParams.has("session") ? streamProjection(url) : undefined
    hostStreams.open(res, viewer, sessionsPayload(found), found, project)
    return true
  }

  if (url.pathname === "/api/sessions" && method === "GET") {
    const found = await currentDiscovery()
    await sendJson(req, res, found.error ? 503 : 200, sessionsPayload(found))
    return true
  }

  if (url.pathname === "/api/activation" && method === "GET") {
    // A specialist nest is a fact of the transcripts, not a separate store (XTRM-1062 §3): this
    // route reads the same discovery the sidebar does, then normalizes one activation transcript.
    const paneId = url.searchParams.get("p") ?? ""
    const activationId = url.searchParams.get("id") ?? ""
    const name = url.searchParams.get("session")
    const sessions = readSessions(url, await currentDiscovery())
    const session = sessions.find((session) => (!name || session.name === name) && session.agents.some((agent) => agent.paneId === paneId))
    if (session) requireGeneration(url, session)
    const agent = session?.agents.find((agent) => agent.paneId === paneId)
    const detail = agent ? activationOf(agent, activationId) : null
    if (!agent || !detail) {
      await sendJson(req, res, 404, { error: "no such activation" })
      return true
    }
    const payload: ActivationPayload = {
      paneId,
      activation: detail.activation,
      githubRepo: detail.activation.worktree ? githubRepoOf(detail.activation.worktree) : null,
      dispatcher: { name: agent.name, provider: agent.provider, sessionId: agent.sessionId, sessionFile: agent.sessionFile },
      events: detail.file ? activationEvents(detail.file, detail.activation) : [],
      capturedAt: Date.now(),
    }
    await sendJson(req, res, 200, payload)
    return true
  }

  // Chain runs (XTRM-1289, ADR-010 §4). A run is not a pane, so it has its own read path: the
  // durable store is the record, and the step drill-down is the attempt's own Pi transcript.
  if (url.pathname === "/api/chain/runs" && method === "GET") {
    await sendJson(req, res, 200, await listChainRuns())
    return true
  }

  if (url.pathname === "/api/chain/run" && method === "GET") {
    const run = url.searchParams.get("run") ?? ""
    const stateDir = url.searchParams.get("stateDir") ?? ""
    const payload = run ? await chainRun(stateDir, run) : null
    if (!payload) {
      await sendJson(req, res, 404, { error: "no such chain run" })
      return true
    }
    await sendJson(req, res, 200, payload)
    return true
  }

  if (url.pathname === "/api/chain/step" && method === "GET") {
    const run = url.searchParams.get("run") ?? ""
    const stateDir = url.searchParams.get("stateDir") ?? ""
    const step = url.searchParams.get("step") ?? ""
    const payload = run && step ? await chainStepTranscript(stateDir, run, step) : null
    if (!payload) {
      await sendJson(req, res, 404, { error: "no such chain step" })
      return true
    }
    await sendJson(req, res, 200, payload)
    return true
  }

  if (url.pathname === "/api/thread" && method === "GET") {
    const session = selectSession(url, await currentDiscovery())
    if (url.searchParams.get("meta") === "1") {
      const meta: ThreadMeta = {
        session: session.name,
        host: session.host,
        tmuxServer: session.tmuxServer,
        defaultSocket: session.defaultSocket,
        serverId: session.serverId,
        generation: session.generation,
        version: versionOf(session),
        agents: session.agents,
        capturedAt: Date.now(),
      }
      await sendJson(req, res, 200, meta)
      return true
    }
    const scope = url.searchParams.get("scope") === "all" ? "all" : "branch"
    const number = (key: string): number | null => {
      const raw = url.searchParams.get(key)
      if (raw == null || raw === "") return null
      const value = Number(raw)
      return Number.isSafeInteger(value) && value >= 0 ? value : null
    }
    const agentIds = scopeAgentIds(session, url.searchParams.get("w"), url.searchParams.get("p"))
    const query = {
      limit: number("limit") ?? undefined,
      before: url.searchParams.get("before")?.startsWith("h.") ? url.searchParams.get("before") : number("before"),
      since: number("since"),
      revision: url.searchParams.get("revision"),
      agentIds,
    }
    const payload = threadOf(session, scope, query)
    const key = query.before == null ? `frame:${JSON.stringify([
      threadCacheKey(session), scope, query.agentIds, query.limit, query.since, query.revision,
      payload.cursor, payload.revision, payload.reset, payload.version, payload.capturedAt,
      // The skipped records are part of the answer: a later read that meets another one must not
      // serve the frame cut before it, or the page keeps saying "1 record" after health counted 2
      // (XTRM-1225 seconder round, found by the two-record test).
      payload.skipped?.records ?? 0, payload.skipped?.bytes ?? 0, payload.skipped?.partial === true,
      createHash("sha256").update(JSON.stringify([payload.agents, payload.specialists])).digest("base64url"),
    ])}` : null
    await sendThread(req, res, key, () => ({ ...payload, events: payload.events.map((event) => liteOf(event, scope)) }))
    return true
  }

  if (url.pathname === "/api/event" && method === "GET") {
    const session = selectSession(url, await currentDiscovery())
    requireGeneration(url, session)
    const paneId = url.searchParams.get("paneId") ?? ""
    const seq = Number(url.searchParams.get("seq"))
    if (!Number.isInteger(seq) || seq < 0) throw new ApiError(400, "invalid seq")
    const agent = session.agents.find((entry) => entry.paneId === paneId)
    if (!agent) throw new ApiError(404, "unknown pane in this session")
    const end = url.searchParams.get("chunkEnd")
    const chunkEnd = end === null ? undefined : Number(end)
    if (chunkEnd !== undefined && (!Number.isSafeInteger(chunkEnd) || chunkEnd <= 0)) throw new ApiError(400, "invalid chunkEnd")
    await sendJson(req, res, 200, detailOf(agent, seq, chunkEnd))
    return true
  }

  if (url.pathname === "/api/send" && method === "POST") {
    requireWrite(req)
    const body = parseWriteBody(await readBody(req), { code: "bad_request" })
    if (typeof body !== "object" || body === null) throw new ApiError(400, "invalid body", { code: "bad_request" })
    const record = body as Record<string, unknown>
    const paneId = typeof record.paneId === "string" ? record.paneId : ""
    const text = typeof record.text === "string" ? record.text.trim() : ""
    if (!/^%\d+$/.test(paneId)) throw new ApiError(400, "invalid pane id")
    if (!text) throw new ApiError(400, "empty message")
    // A send checks the pane against a fresh discovery, not the snapshot.
    const target = (await writeDiscovery()).sessions.find((session) =>
      session.agents.some((agent) => agent.paneId === paneId),
    )
    if (!target) throw new ApiError(404, "pane is not a pi or claude agent in an open tmux session")
    requireWriteGeneration(record, target, paneId)
    if (text.length > MAX_TEXT) throw new ApiError(400, "message too long")

    // One line per send: a literal newline would submit the prompt early. Control characters would be
    // interpreted by the pane as keys, so they are removed before anything reaches tmux (XTRM-1109).
    const flat = flattenMessage(text)
    if (!flat.trim()) throw new ApiError(400, "empty message")
    try {
      // Async, so a slow or wedged tmux cannot block the event loop that serves every other reader.
      await execFileAsync("tmux", tmuxArgs(["send-keys", "-t", paneId, "-l", "--", flat]), { timeout: 5_000 })
      await execFileAsync("tmux", tmuxArgs(["send-keys", "-t", paneId, "Enter"]), { timeout: 5_000 })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new ApiError(502, `tmux send-keys failed: ${message}`)
    }
    await sendJson(req, res, 200, { ok: true, paneId, at: Date.now() })
    return true
  }

  // A stop sends one Escape to the pane of a listed agent and nothing else (XTRM-1088). The pane is
  // checked against a fresh discovery, exactly like a send, so a stale snapshot cannot address a pane
  // that has since been reused by another program.
  if (url.pathname === "/api/stop" && method === "POST") {
    requireWrite(req)
    const body = parseWriteBody(await readBody(req), { code: "bad_request" })
    if (typeof body !== "object" || body === null) throw new ApiError(400, "invalid body", { code: "bad_request" })
    const record = body as Record<string, unknown>
    const sessions = (await writeDiscovery()).sessions
    const paneId = typeof record.paneId === "string" ? record.paneId : ""
    const plan = stopPlan(sessions.flatMap((session) => session.agents), paneId)
    if (!plan.ok) throw new ApiError(plan.code, plan.reason)
    const session = sessions.find((session) => session.agents.some((agent) => agent.paneId === paneId))
    if (session) requireWriteGeneration(record, session, paneId)
    try {
      await execFileAsync("tmux", tmuxArgs(plan.argv), { timeout: 5_000 })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new ApiError(502, `tmux stop failed: ${message}`)
    }
    await sendJson(req, res, 200, { ok: true, paneId: plan.paneId, at: Date.now() })
    return true
  }

  // An operator action on a specialist activation (XTRM-1062 §9.1). The viewer never speaks to a
  // host it cannot address: the pane must hold an activation host, and the request body is
  // validated before anything reaches the socket. A refusal from the host keeps its own code
  // (404 not_found, 409 invalid_state) so the UI can say what happened rather than "failed".
  if (url.pathname === "/api/activation/action" && method === "POST") {
    requireWrite(req)
    const body = parseWriteBody(await readBody(req), { code: "bad_request" })
    if (typeof body !== "object" || body === null) throw new ApiError(400, "invalid body", { code: "bad_request" })
    const record = body as Record<string, unknown>
    const action = record.action
    if (action !== "stop" && action !== "resume" && action !== "retry" && action !== "reply") {
      throw new ApiError(400, "action must be stop, resume, retry or reply", { code: "bad_request" })
    }
    const paneId = typeof record.paneId === "string" ? record.paneId : ""
    const activationId = typeof record.activationId === "string" ? record.activationId : ""
    if (!/^%\d+$/.test(paneId)) throw new ApiError(400, "paneId must look like %12", { code: "bad_request" })
    if (!/^act:[0-9a-f-]{4,64}$/i.test(activationId)) throw new ApiError(400, "activationId must look like act:…", { code: "bad_request" })
    const agent = (await writeDiscovery()).sessions.flatMap((session) => session.agents).find((entry) => entry.paneId === paneId)
    // Ownership is the server's own join, not the visible rows: a settled activation has no row left
    // in the tree, and resuming or retrying it is exactly what an open view does.
    if (!agent || !activationOf(agent, activationId)) {
      throw new ApiError(404, `no activation ${activationId} on ${paneId}`, { code: "not_found" })
    }
    const pid = hostPidOf(agent)
    if (pid === null) throw new ApiError(409, `${paneId} has no activation host`, { code: "invalid_state" })
    // The pane holds the activation, so a missing live host is a state conflict (409), not a 404 for
    // the activation itself; the host's own not_found below still means the activation is gone.
    if (!controlHostForPid(pid)) throw new ApiError(409, `${paneId} has no live activation host`, { code: "invalid_state" })
    const response = await actionForPid(pid, {
      action,
      activationId,
      reason: typeof record.reason === "string" ? record.reason.slice(0, 2_000) : undefined,
      prompt: typeof record.prompt === "string" ? record.prompt.slice(0, 200_000) : undefined,
      modelOverride: typeof record.modelOverride === "string" ? record.modelOverride.slice(0, 200) : undefined,
      messageId: typeof record.messageId === "string" ? record.messageId : undefined,
      body: typeof record.body === "string" ? record.body.slice(0, 200_000) : undefined,
    }, actionTimeout)
    // The request reached the host and no answer came back: the outcome is unknown, not a refusal.
    // The host queues mutations per activation, so a queued stop can still land after this answer;
    // the view re-reads and says so rather than reporting a failure (SPECIALISTS-4537).
    if (!response.ok && response.outcome === "unknown") {
      await sendJson(req, res, 202, {
        ok: false,
        outcome: "unknown",
        action,
        activationId,
        error: {
          code: response.error?.code ?? "internal",
          message: response.error?.message ?? "no answer from the activation host",
        },
        at: Date.now(),
      })
      return true
    }
    if (!response.ok) {
      const code = response.error?.code ?? "internal"
      const status = code === "not_found" ? 404 : code === "invalid_state" ? 409 : code === "internal" ? 502 : 400
      // The code travels beside the message: bad_request and unsupported_version share 400, and the
      // view quotes the host's own words only because the reason rides in the message.
      throw new ApiError(status, response.error?.message ?? "activation action refused", { code })
    }
    await sendJson(req, res, 200, { ok: true, action, activationId, data: response.data ?? null, at: Date.now() })
    return true
  }

  // Answer a permission prompt from the viewer (XTRM-1192). One key, resolved per provider, and only
  // when a fresh capture still shows the prompt: a key sent after the dialog closed would type into the
  // agent's prompt field. The pane is checked against a discovery, the cached one first: a forced
  // refresh is seconds of tmux plus ps on a busy machine, and the operator is staring at a spinner
  // (XTRM-1192, 2026-12-01). The refresh is kept for a pane the cache has never seen.
  if (url.pathname === "/api/attention/answer" && method === "POST") {
    requireWrite(req)
    const body = parseWriteBody(await readBody(req))
    if (typeof body !== "object" || body === null) throw new ApiError(400, "invalid body")
    const record = body as Record<string, unknown>
    const paneId = typeof record.paneId === "string" ? record.paneId : ""
    if (!/^%\d+$/.test(paneId)) throw new ApiError(400, "invalid pane id")
    if (permissionWrites.has(paneId)) throw new ApiError(409, "An answer is already being sent to this pane.")
    permissionWrites.add(paneId)
    try {
      const started = Date.now()
      // Bind approval to the observed dialog AND current pane instance. A stale UI is
      // never allowed to answer a different command just because its dialog is open. The cached
      // snapshot answers the common case; a forced refresh is kept for a pane it has never seen.
      const cached = await currentDiscovery()
      const cachedSession = cached.stale
        ? undefined
        : cached.sessions.filter(isDefaultSocket).find((entry) => entry.agents.some((agent) => agent.paneId === paneId))
      const session = cachedSession ?? (await writeDiscovery()).sessions.find((entry) => entry.agents.some((agent) => agent.paneId === paneId))
      if (!session) throw new ApiError(404, "pane is not a pi or claude agent in an open tmux session")
      if (typeof record.generation !== "string" || !Number.isSafeInteger(record.panePid)) throw new ApiError(409, "Reload the thread to identify the current pane.")
      requireWriteGeneration(record, session, paneId)
      const agent = session.agents.find((entry) => entry.paneId === paneId)!
      const screen = await capturePane(paneId)
      const prompt = screen === null ? null : detectPermissionPrompt(screen, agent.provider)
      if (!prompt) throw new ApiError(409, "no permission prompt is open on this pane")
      if (record.requestId !== prompt.request.id) throw new ApiError(409, "The permission request changed. Review the current prompt.")
      if (prompt.request.truncated && (record.action === "allow" || record.action === "always")) throw new ApiError(409, "The captured request is incomplete. Review and answer in the terminal.")
      const plan = answerPlan([{ paneId, provider: agent.provider }], paneId, record.action, screen)
      if (!plan.ok) throw new ApiError(plan.code, plan.reason)
      try {
        await execFileAsync("tmux", tmuxArgs(plan.argv), { timeout: 5_000 })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        throw new ApiError(502, `tmux answer failed: ${message}`)
      }
      // The key is one resolved character, never prompt text; the line records who answered what, where.
      await audit({
        at: new Date(started).toISOString(),
        route: "/api/attention/answer",
        argv: plan.argv,
        cwd: null,
        paneId: plan.paneId,
        outcome: { status: "ok", reason_code: null, summary: `permission ${plan.action}`, exit: null },
        ms: Date.now() - started,
      })
      // Read the screen again right away: `cleared` tells the card whether the dialog actually closed,
      // so it can keep showing progress instead of vanishing into a stale poll (XTRM-1192).
      const after = await capturePane(plan.paneId)
      const cleared = after !== null && detectPermissionPrompt(after, agent.provider) === null
      await sendJson(req, res, 200, {
        ok: true,
        paneId: plan.paneId,
        action: plan.action,
        at: Date.now(),
        cleared,
      })
    } finally {
      permissionWrites.delete(paneId)
    }
    return true
  }

  // The draft's pickers (XTRM-1163, design note §6): reads, so no requireWrite and no audit line.
  if (url.pathname === "/api/topology" && method === "GET") {
    const cwds = (await currentDiscovery()).sessions.flatMap((session) => session.agents.map((agent) => agent.worktree || agent.cwd))
    await sendJson(req, res, 200, await topology(cwds))
    return true
  }
  // The repository a path belongs to (design note §5.3: the Repo picker's "Other path…" and the issue
  // picker's project both need the main checkout, not a worktree or a subdirectory).
  if (url.pathname === "/api/repo" && method === "GET") {
    const path = url.searchParams.get("path") ?? ""
    if (!path.startsWith("/") || path.length > 4096 || /[\u0000-\u001f\u007f]/.test(path)) throw new ApiError(400, "path must be an absolute path")
    if (!isDir(path)) throw new ApiError(404, `${path} is not a directory`)
    const root = await mainRootOf(path)
    if (!root) throw new ApiError(404, `${path} is not inside a git repository`)
    await sendJson(req, res, 200, { root })
    return true
  }
  // Reference reads share the same host guard and provider authorities as existing picker reads.
  if (url.pathname.startsWith("/api/references/")) {
    if (method !== "GET") throw new ApiError(405, "reference reads are read-only")
    const ref = url.searchParams.get("ref") ?? ""
    const repo = url.searchParams.get("repo") ?? ""
    if (url.pathname === "/api/references/inspector/issue" || url.pathname === "/api/references/inspector/links") {
      if (ref.length > 100 || !ISSUE.test(ref)) throw new ApiError(400, "invalid issue reference")
      const key = ref.toUpperCase()
      const detail = await (url.pathname.endsWith("/links") ? inspectorIssueLinks(key) : inspectorIssueDetail(key))
        .catch(() => { throw new ApiError(502, "Substrate inspector unavailable") })
      await sendJson(req, res, 200, detail)
      return true
    }
    if (url.pathname === "/api/references/inspector/pr") {
      const target = pullTarget(ref, null)
      if (!target || target.repository.length > 201 || target.number > 999999999) throw new ApiError(400, "invalid pull reference")
      const detail = await inspectorPullDetail(target.repository, target.number)
        .catch(() => { throw new ApiError(502, "GitHub inspector unavailable") })
      await sendJson(req, res, 200, detail)
      return true
    }
    if (url.pathname === "/api/references/substrate") {
      if (ref.length > 100 || !ISSUE.test(ref)) throw new ApiError(400, "invalid issue reference")
      const issue = await referenceIssue(ref.toUpperCase()).catch(() => { throw new ApiError(502, "Substrate reference unavailable") })
      await sendJson(req, res, 200, { issue })
      return true
    }
    if (url.pathname === "/api/references/pr") {
      const target = pullTarget(ref, null)
      if (!target) throw new ApiError(400, "invalid pull reference")
      // Source failures remain prose; do not expose CLI stderr or credential diagnostics.
      await sendJson(req, res, 200, { pull: await referencePull(target.repository, target.number).catch(() => null) })
      return true
    }
    if (url.pathname === "/api/references/jira/issue") {
      const key = url.searchParams.get("key") ?? ""
      if (repo.length > 201 || !REPO.test(repo) || key.length > 100 || !JIRA.test(key)) throw new ApiError(400, "invalid Jira reference")
      // Lazy host-only import: no Jira credentials or Console runtime in the client bundle.
      jiraReferenceMiddleware ??= (await import("../../xtrm-app/server/jira-api.ts")).createJiraMiddleware({ prefix: "/api/references/jira" })
      jiraReferenceMiddleware(req, res, () => { void sendJson(req, res, 404, { error: "unknown reference" }) })
      return true
    }
    throw new ApiError(404, "unknown reference read")
  }
  if (url.pathname === "/api/projects" && method === "GET") {
    await sendJson(req, res, 200, { projects: await readSource(projects) })
    return true
  }
  if (url.pathname === "/api/issues" && method === "GET") {
    const ref = url.searchParams.get("ref")
    if (ref !== null) {
      if (!isIssueRef(ref)) throw new ApiError(400, "invalid issue key")
      await sendJson(req, res, 200, { issue: await readSource(() => issueByRef(ref.toUpperCase()), 404) })
      return true
    }
    const project = url.searchParams.get("project") ?? ""
    if (!isProjectId(project)) throw new ApiError(400, "invalid project id")
    await sendJson(req, res, 200, { issues: await readSource(() => issues(project)) })
    return true
  }

  // A launch starts `xt <runtime>` in a new session, a new window or a pane (XTRM-1163, XTRM-1165; design
  // note §3.2, §3.4, §6). It is a write: same-origin JSON only, one audit line per attempt that reached xt.
  if (url.pathname === "/api/launch" && method === "POST") {
    requireWrite(req)
    const body = parseWriteBody(await readBody(req))
    // The git probe is async; it runs once for the requested cwd, before the pure planner reads it.
    const cwd = typeof (body as { cwd?: unknown } | null)?.cwd === "string" ? ((body as { cwd: string }).cwd) : ""
    const root = cwd.startsWith("/") && isDir(cwd) ? await mainRootOf(cwd) : null
    // A window or pane target is checked against the tmux server as it is now, never the cached discovery.
    // The shape is validated first, so a malformed body never costs a tmux read (#530 review).
    const placement = parsePlacement((body as { placement?: unknown } | null)?.placement)
    const windows = typeof placement === "object" && placement.kind !== "session" ? await liveWindows().catch(() => null) : undefined
    const plan = launchPlan(body, { isDir, repoRoot: (path) => (path === cwd ? root : null), socket: TMUX_SOCKET, env: process.env, windows })
    if (!plan.ok) throw new ApiError(plan.code, plan.reason)
    const started = Date.now()
    // xt runs in the main checkout, never in a linked worktree it would refuse to nest under (XTRM-1173).
    const { stdout, stderr, exit } = await runLaunch(plan.argv, plan.runCwd, plan.env)
    const outcome = readOutcome(stdout, stderr, exit)
    await audit({
      at: new Date(started).toISOString(),
      route: "/api/launch",
      argv: auditArgv(plan.argv),
      cwd: plan.runCwd,
      requestedCwd: plan.request.cwd,
      paneId: outcome.paneId,
      outcome: { status: outcome.status, reason_code: outcome.reason_code, summary: outcome.summary, exit: outcome.exit },
      ms: Date.now() - started,
    })
    if (outcome.status === "ok") void refreshDiscovery().catch(() => undefined)
    await sendJson(req, res, 200, { ...outcome, argv: plan.argv })
    return true
  }

  // A move runs native tmux join-pane, break-pane or move-window on the viewer's server (XTRM-1166, design
  // note §5.5, §6). It is a write: same-origin JSON only, a re-read of tmux and of the agents before the
  // move, one audit line, and an undo body in the answer. There is no confirmation: the undo reverses it.
  if (url.pathname === "/api/move" && method === "POST") {
    requireWrite(req)
    const body = parseWriteBody(await readBody(req))
    const readPanes = async () => parsePanes(await moveTmux(["list-panes", "-a", "-F", PANE_FORMAT]))
    let panes
    try {
      panes = await readPanes()
    } catch (error) {
      throw new ApiError(502, `tmux list-panes failed: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`)
    }
    const agents = new Set((await writeDiscovery()).sessions.flatMap((session) => session.agents.map((agent) => agent.paneId)))
    const plan = movePlan(body, { panes, agents })
    if (!plan.ok) throw new ApiError(plan.code, plan.reason)
    const started = Date.now()
    const { argv, errors } = await runMove(plan.steps, moveTmux)
    const after = await readPanes().catch(() => [])
    const request: MoveRequest = plan.request
    const moved = "paneId" in request ? after.find((p) => p.paneId === request.paneId) : after.find((p) => p.windowId === request.windowId)
    const ok = landed(request, moved, plan.source)
    // Landed despite a non-zero exit (a tmux.conf hook): a success, with tmux's message kept as a warning.
    const summary = (
      ok
        ? `moved to ${moved!.session} › ${moved!.windowName || `window ${moved!.windowIndex}`}${errors.length ? ` (tmux reported: ${errors.join("; ")})` : ""}`
        : `the move did not land${errors.length ? `: ${errors.join("; ")}` : ""}`
    ).slice(0, 240)
    await audit({
      at: new Date(started).toISOString(),
      route: "/api/move",
      argv: auditMoveArgv(argv),
      cwd: "",
      paneId: "paneId" in request ? request.paneId : null,
      outcome: { status: ok ? "ok" : "failed", reason_code: null, summary },
      ms: Date.now() - started,
    })
    // The answer waits for a fresh discovery, so the sidebar the client reloads next already shows the move
    // and the next Move menu is built from where things are now, not from the last poll.
    await refreshDiscovery().catch(() => undefined)
    if (!ok) throw new ApiError(502, summary)
    await sendJson(req, res, 200, {
      status: "ok",
      paneId: "paneId" in request ? request.paneId : null,
      windowId: moved!.windowId,
      session: moved!.session,
      window: moved!.windowIndex,
      windowName: moved!.windowName,
      undo: plan.undo,
      ...(errors.length ? { warnings: errors.map((e) => e.slice(0, 240)) } : {}),
    })
    return true
  }

  // The close dialog's read (XTRM-1172, design note §5.4, §6): git state read by the viewer itself, never by
  // `xt worktree release --dry-run`, which nudges the agent (CORE-2825). A read: no requireWrite, no audit line.
  // A pane whose close stopped with the tree kept (XTRM-1179) answers from the server's own record: the pane
  // itself now names the main checkout, so the git read below would refuse it.
  if (url.pathname === "/api/worktree-status" && method === "GET") {
    const paneId = url.searchParams.get("paneId") ?? ""
    if (!/^%\d+$/.test(paneId)) throw new ApiError(400, "invalid pane id")
    const kept = await keptVerdict(paneId)
    if (kept.state === "kept" || kept.state === "unknown") {
      await sendJson(req, res, 200, await keptStatus(paneId, kept.kept, kept.state === "kept" && kept.paneGone === true))
      return true
    }
    const agent = await worktreeAgent(paneId, false)
    await sendJson(req, res, 200, await readStatus(agent))
    return true
  }

  // Commit and push, Discard and Close (XTRM-1172, design note §3.5, §5.4, §6). A write: same-origin JSON only,
  // the pane re-checked against a fresh discovery, the git state re-read before every action, argv only, and
  // one audit line per action that ran.
  if (url.pathname === "/api/worktree-action" && method === "POST") {
    requireWrite(req)
    const body = parseWriteBody(await readBody(req))
    const request = parseAction(body)
    if (typeof request === "string") throw new ApiError(400, request)

    // Retry close (CORE-2841): release by path the tree this server's own close kept for the pane. The pane no
    // longer names it (release respawned it into the main checkout), and the client never supplies a path. The
    // record is persisted, so it survives a viewer restart (XTRM-1179).
    if (request.action === "retry-close") {
      const verdict = await keptVerdict(request.paneId)
      if (verdict.state === "none") {
        throw new ApiError(409, "no kept worktree is recorded for this pane; if a close stopped with the tree kept, remove it by hand with `git -C <main checkout> worktree remove <tree>`")
      }
      const kept = verdict.kept
      // The verdict's command comes from the main checkout git reports for the tree when it could check it (#537).
      const finish = verdict.finish ?? finishCommand(kept.root, kept.worktree)
      if (verdict.state === "gone") {
        throw new ApiError(409, `${verdict.why}; the record is dropped. Remove the worktree by hand: ${finish}`, { finish })
      }
      if (verdict.state === "unknown") {
        // A tmux or git error is not absence (#535 review): the record stays, and the operator can retry.
        throw new ApiError(503, `${verdict.why}; the record is kept, try again`, { finish })
      }
      // The pane now runs a fresh agent in the main checkout; a retry never closes it mid-turn (#535 review).
      // With no pane there is no agent to ask, and nothing to close: the retry only removes the tree.
      if (!verdict.paneGone) {
        let now: ViewerAgent | undefined
        try {
          now = (await writeDiscovery()).sessions.flatMap((session) => session.agents).find((agent) => agent.paneId === request.paneId)
        } catch (error) {
          throw new ApiError(503, `could not read the sessions (${firstLine(error)}); the record is kept, try again`, { finish })
        }
        if (now?.status === "working") throw new ApiError(409, "the pane's new agent is working; Retry close would close it. Stop it with Esc first", { finish })
      }
      // A gone pane is released by path with no process id to close: the kill rule needs `leftPid` to name the pane.
      const answer = await releaseAndClose(retryArgv(kept.worktree, releaseActor(operatorName())), kept.root, kept.worktree, request.paneId, "retry-close", verdict.paneGone ? null : kept.pid)
      await sendJson(req, res, 200, answer)
      return true
    }

    const agent = await worktreeAgent(request.paneId, true)
    // Committing or discarding under a working agent races its edits (§3.6); a close would remove its tree.
    if (agent.status === "working") throw new ApiError(409, "the agent is working; stop it with Esc in the composer first")
    const worktree = agent.worktree!
    const started = Date.now()
    const fresh = await readStatus(agent)

    if (request.action === "close") {
      const blocked = closeBlocked(fresh)
      if (blocked) throw new ApiError(409, `Close thread · ${blocked}`)
      // Release runs from the main checkout (lead, XTRM-1173): a cwd inside the tree it removes is a holder.
      const root = await mainRootOf(worktree)
      if (!root) throw new ApiError(409, `cannot resolve the main checkout of ${worktree}`)
      const answer = await releaseAndClose(releaseArgv(request.paneId, releaseActor(operatorName())), root, worktree, request.paneId, "close")
      await sendJson(req, res, 200, answer)
      return true
    }

    const plan = request.action === "commit-push" ? commitPushSteps(fresh, request.message) : request.action === "unhide" ? unhidePlan(fresh) : discardSteps(fresh, request.files)
    if (!plan.ok) throw new ApiError(plan.code, plan.reason)
    const ran: string[][] = []
    let failure = ""
    for (const step of plan.steps) {
      ran.push(step)
      const result = await worktreeGit(worktree, step, 120_000)
      if (result.exit !== 0) {
        failure = `git ${step[0]} failed: ${lastLines(`${result.stderr}\n${result.stdout}`)}`
        break
      }
    }
    const done =
      request.action === "commit-push"
        ? fresh.files.length
          ? "committed and pushed"
          : "pushed"
        : request.action === "unhide"
          ? `cleared ${fresh.hidden.length} hidden path${fresh.hidden.length === 1 ? "" : "s"}`
          : `discarded ${request.files.length} file${request.files.length === 1 ? "" : "s"}`
    const after = await readStatus(agent).catch(() => null)
    // A cleared flag makes the change it hid an ordinary one: say how many the Changes list gained.
    const revealed = request.action === "unhide" && after ? after.files.length - fresh.files.length : 0
    const summary = (failure || (revealed > 0 ? `${done}; ${revealed} change${revealed === 1 ? "" : "s"} now listed` : done)).slice(0, 600)
    await audit({
      at: new Date(started).toISOString(),
      route: "/api/worktree-action",
      argv: auditGitArgv(worktree, ran, (text) => createHash("sha256").update(text).digest("hex").slice(0, 16)),
      cwd: worktree,
      paneId: request.paneId,
      outcome: { status: failure ? "failed" : "ok", reason_code: request.action, summary: summary.slice(0, 240) },
      ms: Date.now() - started,
    })
    const answer: WorktreeActionAnswer = { status: failure ? "failed" : "ok", action: request.action, summary, status_after: after }
    await sendJson(req, res, 200, answer)
    return true
  }

  throw new ApiError(404, "unknown api route")
}

/**
 * The env of the viewer's tmux calls for a move. A new session takes its environment from the command that
 * creates it, so it gets the allowlist only, never the viewer shell's agent identity (§3.4 conclusion 4).
 */
const defaultMoveTmux: TmuxRun = async (args) => (await execFileAsync("tmux", tmuxArgs(args), { timeout: 5_000, env: moveEnv() })).stdout
let moveTmux: TmuxRun = defaultMoveTmux

/** Tests replace the move's tmux calls (they receive the argv without -S); null restores tmux. */
export function overrideMoveTmux(next: TmuxRun | null): void {
  moveTmux = next ?? defaultMoveTmux
}

function moveEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const key of ["HOME", "PATH", "USER", "LANG", "TMUX_TMPDIR"]) {
    const value = process.env[key]
    if (value) env[key] = value
  }
  return env
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/** A picker source failure is a 502 with the CLI's own message, not a 500. */
async function readSource<T>(load: () => Promise<T>, missing = 502): Promise<T> {
  try {
    return await load()
  } catch (error) {
    throw new ApiError(missing, error instanceof Error ? error.message.split("\n")[0]!.slice(0, 300) : "source failed")
  }
}

type LaunchRunner = (argv: string[], cwd: string, env: Record<string, string>) => Promise<{ stdout: string; stderr: string; exit: number | null }>

/** xt takes seconds to create a worktree and a session; two minutes is the console host's own limit. */
/** The only program the launch route runs; request data only ever becomes xt's arguments (argv, no shell). */
const LAUNCHER = "xt"

const defaultLaunch: LaunchRunner = (argv, cwd, env) =>
  new Promise((resolve) => {
    if (argv[0] !== LAUNCHER) {
      resolve({ stdout: "", stderr: `✗ refused: the launch argv must start with ${LAUNCHER}`, exit: -1 })
      return
    }
    execFile(LAUNCHER, argv.slice(1), { cwd, env, timeout: 120_000, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" }, (error, stdout, stderr) => {
      const code = error && typeof (error as { code?: unknown }).code === "number" ? ((error as { code: number }).code) : error ? -1 : 0
      resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? (error instanceof Error ? error.message : "")), exit: code })
    })
  })

let runLaunch: LaunchRunner = defaultLaunch
/** Tests record the argv and env instead of starting xt; `null` restores the real runner. */
export function overrideLaunchRunner(next: LaunchRunner | null): void {
  runLaunch = next ?? defaultLaunch
}

// --- The close dialog's git and release runners (XTRM-1172) ---------------------------------------------


/**
 * The pane's process id, or its absence, kept apart from a tmux error (#535 review): only absence drops a
 * kept-tree record. `pid: null` with `ok: true` means tmux ran and the pane is not in its list.
 */
type PanePid = { ok: true; pid: number | null } | { ok: false; detail: string }

async function readPanePid(paneId: string): Promise<PanePid> {
  try {
    const out = await moveTmux(["list-panes", "-a", "-F", PANE_PIDS_FORMAT])
    return { ok: true, pid: panePids(out).get(paneId) ?? null }
  } catch (error) {
    return { ok: false, detail: firstLine(error) }
  }
}

/** A path's real spelling, or itself when it cannot be resolved (a gone root, a permission error). */
function realPath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/**
 * Whether a kept-tree record still describes this pane (#535 review, XTRM-1179). The tree is checked first, so every
 * answer that names it also carries a hand command run from the main checkout git reports for it, never from the
 * record's unverified spelling (#537 review). `gone` means the record no longer holds and is dropped; `unknown`
 * means a tmux or git error could not tell, and the record stays.
 */
async function keptVerdict(paneId: string): Promise<
  | { state: "kept"; kept: KeptTree; finish: string; paneGone?: boolean }
  | { state: "none" }
  | { state: "gone"; kept: KeptTree; why: string; finish?: string }
  | { state: "unknown"; kept: KeptTree; why: string; finish?: string }
> {
  const kept = keptTree(paneId)
  if (!kept) return { state: "none" }
  if (!existsSync(kept.worktree)) {
    dropKeptTree(paneId)
    return { state: "gone", kept, why: `${kept.worktree} no longer exists` }
  }
  // The tree must still be a registered linked worktree; release checks the rest.
  const dirs = await worktreeGit(kept.worktree, GIT_DIRS_ARGV, 10_000)
  if (dirs.exit === -1) return { state: "unknown", kept, why: `could not check ${kept.worktree} with git (${lastLines(dirs.stderr)})` }
  if (dirs.exit !== 0 || !isLinkedWorktree(dirs.stdout)) {
    dropKeptTree(paneId)
    return { state: "gone", kept, why: `${kept.worktree} is no longer a linked git worktree` }
  }
  // The recorded main checkout is not trusted either (#537 review): derive it from the tree and compare the two as
  // real paths, so a symlinked or bind-mounted spelling is not a mismatch and a moved root is.
  const common = commonDirOf(dirs.stdout)
  const treeRoot = common ? realPath(rootOfCommonDir(common)) : null
  const finish = treeRoot ? finishCommand(treeRoot, kept.worktree) : finishCommand(kept.root, kept.worktree)
  if (!treeRoot || treeRoot !== realPath(kept.root)) {
    dropKeptTree(paneId)
    return { state: "gone", kept, why: `${kept.worktree} belongs to ${treeRoot ?? "no main checkout"}, not the recorded ${kept.root}`, finish }
  }
  const pane = await readPanePid(paneId)
  if (!pane.ok) return { state: "unknown", kept, why: `could not read the pane list (${pane.detail})`, finish }
  // A gone pane is not a reason to forget the tree: nothing can be killed, and release by path still removes it.
  // Dropping the record here left the operator with a hand command that release itself answers with `stopped`
  // (XTRM-1179 follow-up).
  if (pane.pid === null) return { state: "kept", kept, finish, paneGone: true }
  if (kept.pid !== null && pane.pid !== kept.pid) {
    dropKeptTree(paneId)
    return { state: "gone", kept, why: "the pane runs another process than the one release left", finish }
  }
  return { state: "kept", kept, finish }
}

/** The read's stopped answer: the record's tree, release's reason, and the hand command (XTRM-1179). */
async function keptStatus(paneId: string, kept: KeptTree, paneGone = false): Promise<KeptWorktreeStatus> {
  const found = (await currentDiscovery().catch(() => null))?.sessions.filter(isDefaultSocket).flatMap((session) => session.agents).find((agent) => agent.paneId === paneId)
  return {
    paneId,
    name: found?.name ?? paneId,
    agentStatus: found?.status ?? "unknown",
    worktree: kept.worktree,
    stopped: {
      worktree: kept.worktree,
      root: kept.root,
      finish: finishCommand(kept.root, kept.worktree),
      detail: kept.detail,
      blockers: kept.blockers,
      // A record whose stop could not read the pane's process id never closes the pane on Retry (#537 review),
      // and a pane that is gone cannot be closed at all.
      closesPane: kept.pid !== null && !paneGone,
      ...(paneGone ? { paneGone } : {}),
    },
  }
}

/**
 * Runs a release (by pane for Close, by path for Retry close) from the main checkout and acts on its typed outcome
 * (§5.4): released → kill-pane when the tree is gone, the pane still exists, and it is the process the stop left;
 * stopped-not-removed → the tree is recorded for Retry close (on disk, XTRM-1179) and the pane stays; anything else
 * is answered verbatim. Release exits non-zero for every action but released and checked; a printed outcome is a
 * result, not an error. One audit line.
 *
 * `leftPid` is a Retry close's recorded pane process id (#537 review). A pane is killed only when that id is known
 * and still the pane's: a record whose stop could not read the pane list never closes the pane, because the fresh
 * read would name whatever process runs there now, not the one release left.
 */
async function releaseAndClose(argv: string[], root: string, worktree: string, paneId: string, action: "close" | "retry-close", leftPid?: number | null): Promise<WorktreeActionAnswer> {
  const started = Date.now()
  const ran = await runRelease(argv, root, launchEnv(process.env, TMUX_SOCKET))
  const outcome = readRelease(ran.stdout, ran.stderr, ran.exit)
  const state = closeState(outcome)
  const pane = await readPanePid(paneId)
  const pid = pane.ok ? pane.pid : null
  // A retry knows which process it may close: the one the stop left. Close acts on the pane it just discovered.
  const killable = leftPid === undefined ? pid !== null : leftPid !== null && pid === leftPid
  let killed = false
  let killError = ""
  // A retry runs after the pane was respawned with a fresh agent: it is closed only while that agent is not working.
  let keptBusy = false
  if (action === "retry-close" && shouldKillPane(outcome, existsSync(worktree), killable)) {
    const now = (await writeDiscovery().catch(() => null))?.sessions.flatMap((session) => session.agents).find((agent) => agent.paneId === paneId)
    keptBusy = now?.status === "working"
  }
  if (!keptBusy && shouldKillPane(outcome, existsSync(worktree), killable)) {
    try {
      await moveTmux(["kill-pane", "-t", paneId])
      killed = true
    } catch (error) {
      killError = `; kill-pane failed: ${firstLine(error)}`
    }
  }
  // A retry left the pane open either because its record never knew the process id, or because the pane has run
  // another process since the verdict (it was recreated between the check and the release): say which (#537 review).
  const leftOpenUnknown = action === "retry-close" && leftPid === null && pid !== null && state === "released" && !killed
  const leftOpenOther = action === "retry-close" && leftPid != null && pid !== null && pid !== leftPid && state === "released" && !killed
  const leftOpenGone = action === "retry-close" && pid === null && state === "released" && !killed
  const paneNote = leftOpenGone
    ? "; pane left open: it is gone, so there was nothing to close"
    : leftOpenUnknown
      ? "; pane left open: the record does not know its process id, so Retry close never closes it"
      : leftOpenOther
        ? `; pane left open: it runs another process now (pid ${pid}), not the one release left`
        : ""
  // A pane tmux reported absent cannot be reopened, so its record would be dead weight. A tmux error leaves the
  // pane unknown: the record is written with a null pid, and a later Retry then never kills that pane.
  if (state === "stopped-kept") {
    // A retry keeps the process id it knew (null stays null): it never upgrades an unknown pane into a killable one.
    // A tree kept while no pane exists keeps a record with a null pid, so the next Retry still removes it and never
    // closes whatever may appear in that pane later.
    const recorded = leftPid === undefined ? pid : leftPid
    recordKeptTree(paneId, { worktree, root, pid: recorded, detail: outcome.detail, blockers: outcome.blockers, at: new Date().toISOString() })
  } else if (state === "released") dropKeptTree(paneId)
  const status: WorktreeActionAnswer["status"] = state === "released" ? "ok" : state === "stopped-kept" ? "stopped" : state
  // The dialog shows release's reason whole (readRelease keeps 600 characters); the audit line keeps 240.
  const summary = `${outcome.action}: ${outcome.detail}${killed ? "; pane closed" : ""}${paneNote}${keptBusy ? "; pane kept: its new agent is working" : ""}${killError}`.slice(0, 700)
  await audit({
    at: new Date(started).toISOString(),
    route: "/api/worktree-action",
    argv: [...argv, ...(killed || killError ? [";", "tmux", "-S", TMUX_SOCKET, "kill-pane", "-t", paneId] : [])],
    cwd: root,
    paneId,
    outcome: { status, reason_code: outcome.action, summary: summary.slice(0, 240), exit: ran.exit },
    ms: Date.now() - started,
  })
  await refreshDiscovery().catch(() => undefined)
  return {
    status,
    action,
    summary,
    blockers: outcome.blockers,
    release: outcome.action,
    killed,
    ...(state === "stopped-kept" ? { finish: finishCommand(root, worktree) } : {}),
  }
}

/** One agent of a fresh (writes) or current (reads) discovery that has a worktree. */
async function worktreeAgent(paneId: string, fresh: boolean): Promise<ViewerAgent> {
  if (!/^%\d+$/.test(paneId)) throw new ApiError(400, "invalid pane id")
  const found = (fresh ? await writeDiscovery() : await currentDiscovery()).sessions.filter(isDefaultSocket).flatMap((session) => session.agents).find((agent) => agent.paneId === paneId)
  if (!found) throw new ApiError(404, "pane is not a pi or claude agent in an open tmux session")
  if (!found.worktree || !found.worktree.startsWith("/")) throw new ApiError(409, "the pane has no worktree (@agent_worktree is unset)")
  // Only a linked worktree is closed, committed or discarded from here, never a main checkout. After release
  // respawns a pane, the new agent starts in the main checkout and stamps it as its worktree (seen in the
  // close gate); without this check the dialog would read, commit or discard there.
  // Git decides, not the path's spelling: a main checkout's git dir is its common dir (#534 review).
  const dirs = await worktreeGit(found.worktree, GIT_DIRS_ARGV, 10_000)
  if (dirs.exit !== 0) throw new ApiError(409, `${found.worktree} is not a git worktree any more`)
  if (!isLinkedWorktree(dirs.stdout)) throw new ApiError(409, `the pane works in the main checkout ${found.worktree}; there is no worktree to close`, { code: NO_WORKTREE_CODE })
  return found
}

/** The git state with the "not pushed" count; a git failure is a 502 with git's own line. */
async function readStatus(agent: ViewerAgent): Promise<WorktreeStatus> {
  const worktree = agent.worktree!
  const read = async (args: readonly string[]) => {
    const result = await worktreeGit(worktree, args, 10_000)
    if (result.exit !== 0) throw new ApiError(502, `git ${args[0]} failed: ${lastLines(result.stderr)}`)
    return result.stdout
  }
  const status = parseStatus(await read(STATUS_ARGV))
  // Release's own scaffolding carries these flags by design and it does not refuse them, so the dialog must not
  // either; only a path release would refuse can block a close.
  const hidden = parseHidden(await read(HIDDEN_ARGV)).filter((entry) => !releaseExemptsHidden(worktree, entry.path))
  let ahead = status.upstream ? status.aheadOfUpstream : null
  if (ahead === null) {
    const defaults = (await read(DEFAULT_REFS_ARGV)).split("\n").map((line) => line.trim()).filter(Boolean)
    ahead = Number((await read(noUpstreamArgv(defaults))).trim()) || 0
  }
  const issue = await moveTmux(["show-options", "-p", "-v", "-t", agent.paneId, "@agent_issue"])
    .then((out) => out.trim())
    .catch(() => "")
  return {
    paneId: agent.paneId,
    name: agent.name,
    worktree,
    branch: status.branch,
    upstream: status.upstream,
    ahead,
    files: status.files,
    hidden,
    agentStatus: agent.status,
    issue: /^[A-Za-z][A-Za-z0-9]*-\d+(?:\.\d+)*$/.test(issue) ? issue : null,
  }
}

type GitRunner = (worktree: string, args: readonly string[], timeout: number) => Promise<{ stdout: string; stderr: string; exit: number }>

/**
 * The env of a git call: the launch allowlist, the ssh agent for a push, and no terminal prompt, so a push
 * that needs credentials fails instead of hanging. Hooks run with this env.
 */
function gitEnv(): Record<string, string> {
  const env = launchEnv(process.env, TMUX_SOCKET)
  delete env.XTRM_SESSION_SOCKET
  if (process.env.SSH_AUTH_SOCK) env.SSH_AUTH_SOCK = process.env.SSH_AUTH_SOCK
  env.GIT_TERMINAL_PROMPT = "0"
  return env
}

const defaultGit: GitRunner = (worktree, args, timeout) =>
  new Promise((resolve) => {
    execFile("git", gitArgv(worktree, args), { env: gitEnv(), timeout, maxBuffer: 8 * 1024 * 1024, encoding: "utf8" }, (error, stdout, stderr) => {
      const code = error && typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : error ? -1 : 0
      resolve({ stdout: String(stdout ?? ""), stderr: String(stderr || (error instanceof Error ? error.message : "")), exit: code })
    })
  })
let worktreeGit: GitRunner = defaultGit

/** Tests record the git argv instead of running git; null restores git. */
export function overrideWorktreeGit(next: GitRunner | null): void {
  worktreeGit = next ?? defaultGit
}

type ReleaseRunner = (argv: string[], cwd: string, env: Record<string, string>) => Promise<{ stdout: string; stderr: string; exit: number | null }>
/** Release is xt, through the same constant-launcher runner as a launch. */
let runRelease: ReleaseRunner = (argv, cwd, env) => runLaunch(argv, cwd, env)

/** Tests record the release argv instead of starting xt; null restores the real runner. */
export function overrideReleaseRunner(next: ReleaseRunner | null): void {
  runRelease = next ?? ((argv, cwd, env) => runLaunch(argv, cwd, env))
}

/**
 * The operator release records as the confirming actor (`pi-viewer:<operator>`). The prefix keeps its
 * pre-rename name (XTRM-1219): audit history and release records already carry it.
 */
function operatorName(): string {
  try {
    return userInfo().username
  } catch {
    return process.env.USER ?? ""
  }
}

function firstLine(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).split("\n")[0]!.slice(0, 200)
}

/** The last lines of a tool's output, for a reason the dialog shows. */
function lastLines(text: string): string {
  const lines = text.split("\n").map((line) => line.trim()).filter(Boolean)
  return lines.slice(-3).join(" · ").slice(0, 500) || "no output"
}

/** Test seam: shorten the action deadline so a silent host is cheap to assert. */
export function overrideActionTimeout(next: number | null): void {
  actionTimeout = next ?? ACTION_TIMEOUT_MS
}

export async function handleApi(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  let pathname = "?"
  try {
    // Inside the try: a malformed request target used to throw past this catch, and the transport
    // answered 500 with the raw message (XTRM-1116, PR #512 review).
    const url = new URL(req.url ?? "/", "http://localhost")
    pathname = url.pathname
    if (!url.pathname.startsWith("/api/")) return false
    // Reads too: a rebinding page could otherwise page through transcripts (XTRM-1109 round 2).
    const host = hostVerdict(req.headers)
    if (!host.ok) {
      const kind = (req.method ?? "GET") === "GET" ? "read" : "write"
      console.warn(`[threads] ${kind} refused: ${host.reason}`)
      throw new ApiError(403, host.reason)
    }
    return await route(req, res)
  } catch (error) {
    if (error instanceof ApiError) {
      await sendJson(req, res, error.status, { ...error.extra, error: error.message })
      return true
    }
    // The detail stays in the server log; the client gets a fixed message, never a stack or a path.
    console.error("[threads] api error", pathname, error)
    await sendJson(req, res, 500, { error: INTERNAL_ERROR })
    return true
  }
}
