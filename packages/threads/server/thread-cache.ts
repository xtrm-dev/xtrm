import type { ThreadPayload, ViewerAgent, ViewerEvent } from "../src/shared/types.ts"
import { channelEvent, channelTurns } from "../src/lib/thread.ts"
import { applyIntercomResults } from "./intercom.ts"
import { normalizeClaudeEvent, parseClaudeFile } from "./claude.ts"
import { normalizeEvent, parseSessionFile, piBranch, type NormalizeOptions } from "./session.ts"
import { specialistEventsFor } from "./specialists.ts"
import { forget, MAX_SKIP_RECORDS, previousRange, retain, retained, retainedKeys, skipStatsFor, timed, UNREADABLE, walkBoundary, type TranscriptRange } from "./transcripts.ts"
import type { ParsedFile } from "./session.ts"

/**
 * Poll costs stay proportional to what actually changed:
 *
 * - an agent transcript is normalized once and then updated entry-by-entry
 *   (Claude's in-place entry mutation is tracked by entry revision);
 * - the session keeps one sorted event list and a monotonic cursor per event,
 *   so a poll returns `cursor > since` and nothing else;
 * - the first response is a window of the newest turns, not the whole file.
 *
 * `revision` identifies this cached session generation. A client that sees a
 * different revision (server restart, file shrink, agent set change) reloads
 * the window instead of merging across a broken cursor space.
 */

const DEFAULT_TURNS = 150
const MAX_TURNS = 300
const OPTIONS: NormalizeOptions = { raw: false }

interface AgentEntry {
  key: string
  generation: string
  bytes: number
  previousEnd: number
  branchParent?: string | null
  events: ViewerEvent[]
  versions: number[]
  /** The file ended in an unfinished record on the last read, so the next pass looks at it again. */
  tailOpen?: boolean
}

interface CachedEvent {
  event: ViewerEvent
  cursor: number
}

interface SessionCache {
  revision: string
  events: Map<string, CachedEvent>
  sorted: ViewerEvent[]
  counter: number
  dirty: boolean
  agents: Map<string, AgentEntry>
  /** Scope views, rebuilt only when the cache counter moves. */
  views: Map<string, ScopeView>
}

/**
 * The events one (scope, agent set) pair shows, plus the windows already cut from them.
 * A view is valid for one cache counter: any change to the session list moves the counter.
 */
interface ScopeView {
  counter: number
  /** The session revision the view was cut from. */
  base: string
  scope: ThreadQuery["scope"]
  /** The revision a client sees: the base, extended by the scope's agent-set tag. */
  revision: string
  sorted: ViewerEvent[]
  filtered: ViewerEvent[]
  pages: Map<string, ThreadPayload>
  agentIds: readonly string[] | null
}

const VIEWS_MAX = 12
const PAGES_MAX = 8

const sessionKey = (name: string) => `thread:${name}`
let revisionSeq = 0

/**
 * Read one agent's transcript, or say so and carry nothing (XTRM-1109, PR #512 review). A file that was
 * deleted, rotated or locked between discovery and this read used to throw out of the route and turn
 * every viewer request into a 500; now that agent's turn contributes no new events and the rest of the
 * thread still renders. The next poll picks the file up again if it comes back.
 */
function readTranscript(agent: ViewerAgent, range?: TranscriptRange): ParsedFile | null {
  if (!agent.sessionFile) return null
  try {
    const parse = agent.provider === "claude" ? parseClaudeFile : parseSessionFile
    return parse(agent.sessionFile, range)
  } catch (error) {
    console.warn(
      `[threads] transcript unreadable: ${agent.name} ${agent.sessionFile}`,
      error instanceof Error ? error.message : error,
    )
    return null
  }
}

function agentKey(agent: ViewerAgent): string {
  return [
    agent.id,
    agent.name,
    agent.provider ?? "",
    agent.sessionFile ?? "",
    agent.modifiedAt,
    agent.eventCount,
  ].join("|")
}

// Keep legacy ordinals for short files; larger windows use disjoint byte-based sequences.
const OFFSET_SEQ = 2 ** 40

export function eventSeq(parsed: ParsedFile, index: number): number {
  return parsed.positions ? OFFSET_SEQ + parsed.positions[index] : index
}

function normalizeEntry(agent: ViewerAgent, parsed: ParsedFile, index: number, end?: number): ViewerEvent {
  const normalize = agent.provider === "claude" ? normalizeClaudeEvent : normalizeEvent
  const raw = parsed.events[index]
  const event = normalize(raw, agent, eventSeq(parsed, index),
    typeof raw.id !== "string" || parsed.branchIds.has(raw.id), OPTIONS)
  if (end !== undefined) event.chunkEnd = end
  return event
}

function updateAgent(agent: ViewerAgent, previous?: AgentEntry): { entry: AgentEntry; changed: Set<string>; reset: boolean } {
  const key = agentKey(agent)
  // A file that ended in an unfinished record is read once more even when discovery reports nothing new:
  // an unchanged size on that second read is what proves the record final, and a record no window can
  // hold must be named rather than swallowed (XTRM-1225 review 6140806903, item 5).
  if (previous?.key === key && !previous.tailOpen) return { entry: previous, changed: new Set(), reset: false }
  const parsed = readTranscript(agent)
  // Read errors have no events to merge. The next discovery can retry the same file — and the second
  // look at an open tail is given up here, so a file that cannot be read is not re-opened on every poll.
  if (!parsed && previous) {
    return { entry: previous.tailOpen ? { ...previous, tailOpen: false } : previous, changed: new Set(), reset: false }
  }
  const generation = JSON.stringify([agent.sessionFile, agent.provider, agent.name, parsed?.identity, parsed?.nominalStart])
  const reset = Boolean(previous && (previous.generation !== generation || (parsed && previous.events.length > parsed.events.length)))
  const changed = new Set<string>()
  const versions: number[] = []
  const events: ViewerEvent[] = []
  const oldEvents = reset ? [] : previous?.events ?? []
  let bytes = 512
  if (parsed) for (let index = 0; index < parsed.events.length; index += 1) {
    const raw = parsed.events[index]
    const version = parsed.entryVersions?.[index] ?? 0
    const onBranch = typeof raw.id !== "string" || parsed.branchIds.has(raw.id)
    const old = oldEvents[index]
    const event = old && old.onBranch === onBranch && previous?.versions[index] === version
      ? old : normalizeEntry(agent, parsed, index)
    if (event !== old) changed.add(event.id)
    versions.push(version)
    events.push(event)
  }
  const applied = changed.size ? applyIntercomResults(events) : events
  for (let index = 0; index < applied.length; index += 1) {
    const event = applied[index]
    bytes += eventCost(event)
    if (event.intercom || event.intercoms) {
      const old = oldEvents[index]
      if (!old || JSON.stringify([event.intercom, event.intercoms]) !== JSON.stringify([old.intercom, old.intercoms])) {
        changed.add(event.id)
      }
    }
  }
  return {
    entry: {
      key, generation, events: applied, versions, bytes,
      previousEnd: parsed?.previousEnd ?? 0, branchParent: parsed?.branchParent,
      tailOpen: parsed?.unterminated === true,
    },
    changed,
    reset,
  }
}

/**
 * The session cache keeps one full event; `/api/thread` keeps a second, `lite` copy of the same
 * display strings for the wire (api.ts `liteOf`). That copy lives exactly as long as the event it
 * shadows, so it is charged here rather than left out of the ledger's arithmetic (XTRM-1225
 * review, L1).
 */
function eventCost(event: ViewerEvent): number {
  let chars = event.summary.length + (event.text?.length ?? 0) + (event.input?.length ?? 0) + (event.output?.length ?? 0)
  for (const part of event.parts ?? []) chars += (part.text?.length ?? 0) + (part.input?.length ?? 0) + (part.summary?.length ?? 0) + 128
  for (const item of event.intercoms ?? []) chars += item.body.length + 128
  return 768 + 3 * (chars + (event.intercom?.body.length ?? 0))
}

function sessionOf(name: string): SessionCache {
  let cache = retained<SessionCache>(sessionKey(name))
  if (!cache) {
    cache = {
      revision: `${name}:${Date.now().toString(36)}:${++revisionSeq}`,
      events: new Map(),
      sorted: [],
      counter: 0,
      dirty: false,
      agents: new Map(),
      views: new Map(),
    }
  }
  return cache
}

function rebuild(cache: SessionCache, agents: ViewerAgent[]) {
  const changedSet = cache.agents.size && (cache.agents.size !== agents.length || agents.some((agent) => !cache.agents.has(agent.id)))
  if (changedSet) {
    cache.events.clear()
    cache.counter = 0
    cache.dirty = true
    cache.agents.clear()
    cache.revision = `${cache.revision.split(":")[0]}:${Date.now().toString(36)}:${++revisionSeq}`
  }

  for (const agent of agents) {
    const previous = cache.agents.get(agent.id)
    const { entry, changed, reset: agentReset } = updateAgent(agent, previous)
    if (entry === previous) continue
    cache.agents.set(agent.id, entry)
    if (agentReset) {
      for (const id of [...cache.events.keys()]) {
        if (id.startsWith(`${agent.id}:`)) cache.events.delete(id)
      }
      cache.dirty = true
      cache.revision = `${cache.revision.split(":")[0]}:${Date.now().toString(36)}:${++revisionSeq}`
    }
    for (const event of entry.events) {
      const known = cache.events.get(event.id)
      if (known && !changed.has(event.id)) {
        known.event = event
        continue
      }
      cache.events.set(event.id, { event, cursor: ++cache.counter })
      cache.dirty = true
    }
  }
}

function sortedEvents(cache: SessionCache): ViewerEvent[] {
  if (!cache.dirty) return cache.sorted
  cache.sorted = [...cache.events.values()]
    .map((item) => item.event)
    .sort((a, b) => a.at - b.at || a.agentId.localeCompare(b.agentId) || a.seq - b.seq)
  cache.views.clear()
  cache.dirty = false
  return cache.sorted
}

function cursorOf(cache: SessionCache, event: ViewerEvent): number {
  return cache.events.get(event.id)?.cursor ?? 0
}

function includeTurn(set: Set<string>, turn: ReturnType<typeof channelTurns>[number]) {
  for (const event of turn.users) set.add(event.id)
  for (const event of turn.inbound) set.add(event.id)
  for (const event of turn.sent) set.add(event.id)
  if (turn.final) set.add(turn.final.id)
  for (const item of turn.activity) {
    if (item.event) set.add(item.event.id)
    if (item.call) set.add(item.call.id)
    if (item.result) set.add(item.result.id)
  }
}

function page(
  cache: SessionCache,
  view: ScopeView,
  serverId: string,
  scope: "branch" | "all",
  limit: number,
  before: number | null,
): ThreadPayload {
  const memoKey = `${limit}|${before ?? ""}`
  const memo = view.pages.get(memoKey)
  if (memo) return memo

  const filtered = view.filtered
  const boundary = before == null ? filtered.length : indexOfCursor(cache, filtered, before)
  const universe = before == null ? filtered : filtered.slice(0, boundary)
  const turns = channelTurns(universe)
  const start = Math.max(0, turns.length - limit)
  const chosen = turns.slice(start)
  const ids = new Set<string>()
  for (const turn of chosen) includeTurn(ids, turn)

  let events = filtered.filter((event) => ids.has(event.id))
  if (scope === "all" && events.length) {
    const cursors = events.map((event) => cursorOf(cache, event))
    const low = Math.min(...cursors)
    const high = Math.max(...cursors)
    const meta = filtered.filter((event) => {
      if (event.kind !== "meta") return false
      const cursor = cursorOf(cache, event)
      return cursor >= low && cursor <= high
    })
    const byId = new Map(events.map((event) => [event.id, event]))
    for (const event of meta) byId.set(event.id, event)
    events = [...byId.values()]
  }
  // An empty page is only ever answered with a way back: `earlier` is null when nothing older is
  // known, so the client never holds a "load previous" control that cannot make progress
  // (XTRM-1225 review, B1).
  if (!events.length) {
    events = universe.slice(-Math.max(1, limit))
  }
  events.sort((a, b) => a.at - b.at || a.agentId.localeCompare(b.agentId) || a.seq - b.seq)

  const first = events[0]
  const earlierTurns = Math.max(start, !turns.length ? universe.length - events.length : 0)
  const history = historyCursor(view, cache, view.agentIds)
  const earlier = earlierTurns && first ? cursorOf(cache, first) : history
    ?? (first ? cursorOf(cache, first) : null)
  const result: ThreadPayload = {
    session: cache.revision.split(":")[0],
    serverId,
    version: "",
    agents: [],
    capturedAt: Date.now(),
    events,
    cursor: cache.counter,
    revision: view.revision,
    hasEarlier: earlierTurns > 0 || history !== null,
    earlier,
    earlierTurns,
  }
  if (view.pages.size >= PAGES_MAX) {
    const oldest = view.pages.keys().next().value
    if (oldest !== undefined) view.pages.delete(oldest)
  }
  view.pages.set(memoKey, result)
  return result
}

function indexOfCursor(cache: SessionCache, events: ViewerEvent[], cursor: number): number {
  const index = events.findIndex((event) => cursorOf(cache, event) === cursor)
  return index >= 0 ? index : events.length
}

type HistoryPosition = [agentId: string, end: number, piAnchor: string | null]

function encodeHistory(view: ScopeView, positions: HistoryPosition[]): string | null {
  return positions.length ? `h.${Buffer.from(JSON.stringify([view.revision, view.scope, positions])).toString("base64url")}` : null
}

function historyCursor(view: ScopeView, cache: SessionCache, ids: readonly string[] | null): string | null {
  const positions: HistoryPosition[] = []
  for (const [id, entry] of cache.agents) {
    if (entry.previousEnd > 0 && (!ids || ids.includes(id))) positions.push([id, entry.previousEnd, entry.branchParent ?? null])
  }
  return encodeHistory(view, positions)
}

function backfill(cache: SessionCache, view: ScopeView, agents: ViewerAgent[], scope: ThreadQuery["scope"], cursor: string, limit: number) {
  if (!cursor.startsWith("h.") || cursor.length > 8_192) return null
  let positions: unknown
  try {
    const [revision, cursorScope, entries] = JSON.parse(Buffer.from(cursor.slice(2), "base64url").toString("utf8"))
    if (revision !== view.revision || cursorScope !== view.scope) return null
    positions = entries
  } catch {
    return null
  }
  const bounded: HistoryPosition[] = []
  if (!Array.isArray(positions) || positions.length > agents.length) return null
  const seen = new Set<string>()
  for (const position of positions) {
    if (!Array.isArray(position) || position.length !== 3) return null
    const [id, end, anchor] = position
    const entry = typeof id === "string" && cache.agents.get(id)
    if (!entry || seen.has(id) || (view.agentIds && !view.agentIds.includes(id)) ||
        !Number.isSafeInteger(end) || end <= 0 || end > entry.previousEnd ||
        (anchor !== null && typeof anchor !== "string")) return null
    seen.add(id)
    bounded.push([id, end, anchor])
  }

  // One bounded read per request, rotating through the panes that still have history.
  const next = bounded.shift()
  if (!next) return null
  const [id, end, anchor] = next
  const agent = agents.find((a) => a.id === id)
  if (!agent) return null
  // A window that lands inside an unreadable record answers nothing, so find the nearest record
  // boundary below the cursor whose record a window can hold. The walk steps over unreadable
  // records one boundary at a time, so a run of them costs a seek each and the readable rows behind
  // the run stay reachable (XTRM-1225 review 6140428814, blocker); it never claims the end of the
  // history while a readable record remains behind the cursor.
  if (!agent.sessionFile) return null
  // One request funds the bound once: every boundary walk below draws on the same remaining budget
  // instead of re-funding `MAX_SKIP_RECORDS` per outer step (XTRM-1225 review 6140806903, item 6).
  let budget = MAX_SKIP_RECORDS
  const step = (from: number): number => {
    const walk = walkBoundary(agent.sessionFile!, from, budget)
    budget -= walk.walked
    return walk.end
  }
  let windowEnd = step(end)
  // `UNREADABLE` means the record below is longer than the scan cap, so nothing below it can be
  // read: the history does end here, but not cleanly, and a reader that only sees `hasEarlier: false`
  // reads it as "this transcript began at the top". The payload says which it is, so the view prints
  // the reason instead of a control that would never progress (XTRM-1225 review 6140806903, B2).
  if (windowEnd === UNREADABLE) {
    return { events: [], earlier: null, hasEarlier: false, earlierTurns: 0, unreadableEarlier: true }
  }
  if (!windowEnd) return { events: [], earlier: null, hasEarlier: false, earlierTurns: 0 }
  let parsed = readTranscript(agent, previousRange(windowEnd))
  let guard = MAX_SKIP_RECORDS
  // The boundary holds a record that fits, so an empty answer here means that record did not parse.
  // Step to the next readable boundary below rather than answering the end of the history.
  while (parsed && !parsed.events.length && budget > 0 && guard-- > 0) {
    const below = step(parsed.previousEnd ?? 0)
    // The first step guards this case; every later one must too, or a run of unreadable records met
    // inside the loop falls through to the clean-end answer while readable rows sit below it
    // (XTRM-1225 review 6141790232).
    if (below === UNREADABLE) {
      return { events: [], earlier: null, hasEarlier: false, earlierTurns: 0, unreadableEarlier: true }
    }
    if (below <= 0) break
    windowEnd = below
    parsed = readTranscript(agent, previousRange(windowEnd))
  }
  if (!parsed) return null
  if (!parsed.events.length) {
    // Two ways to run out on the way down: no records left to step over (budget), or too many
    // windows that parsed to nothing (guard). Both must answer the down-page: falling through to the
    // clean end while readable rows sit below is the defect this walk exists to prevent
    // (XTRM-1225 review 6142409931).
    if ((budget <= 0 || guard <= 0) && windowEnd > 0 && windowEnd < end) {
      // The request's budget went on stepping over the run and the window it reached still holds
      // only unreadable records. Answer an empty page that points DOWN instead of claiming the end
      // of the history: the cursor strictly decreases, the skip this read recorded is on the page,
      // and the next click carries on. Telling the reader the history ended while rows sit below
      // the run is the defect this walk exists to prevent (XTRM-1225 review 6140806903, items 5/6).
      bounded.push([id, windowEnd, anchor])
      const earlier = encodeHistory(view, bounded)
      return { events: [], earlier, hasEarlier: earlier !== null, earlierTurns: 0 }
    }
    // Nothing readable is left behind the cursor: this is the one honest end of the history.
    return { events: [], earlier: null, hasEarlier: false, earlierTurns: 0 }
  }
  // The cursor's anchor names a record in a NEWER window, which is how the branch walk continues
  // across pages. When that record is not in this window — typically because it is the oversized
  // record the reader had to step over — the walk cannot start, every row here looks off-branch,
  // and the page answers empty while `hasEarlier` goes false: readable rows silently lost. Fall
  // back to the window's own leaf, which is what a window without an anchor does anyway.
  const anchorHere = anchor !== null && parsed.seqById.has(anchor) ? anchor : undefined
  const branch = agent.provider === "pi" ? piBranch(parsed.events, parsed.seqById, anchorHere) : null
  const entries = branch ? { ...parsed, ...branch } : parsed
  const rows = entries.events.map((raw, index) => ({
    offset: entries.positions?.[index] ?? 0,
    event: normalizeEntry(agent, entries, index, windowEnd),
    parentId: typeof raw.parentId === "string" ? raw.parentId : null,
  }))
  const scoped = rows.filter((row) => scope === "all" || channelEvent(row.event))
  // The window is a page like any other: honour the caller's page size, and keep the count label
  // honest by naming the turns this window still holds back (XTRM-1225 review, M4).
  const turns = channelTurns(scoped.map((row) => row.event))
  const start = Math.max(0, turns.length - limit)
  const ids = new Set<string>()
  for (const turn of turns.slice(start)) includeTurn(ids, turn)
  const kept = scoped.filter((row) => ids.has(row.event.id))
  const events = applyIntercomResults(kept.map((row) => row.event))
  if (scope === "all" && kept.length) {
    // `page()` adds the meta rows the Channel view hides; a backfilled page must do the same or the
    // view changes shape the moment the operator scrolls (XTRM-1225 review, M4).
    const low = Math.min(...kept.map((row) => row.offset))
    const high = Math.max(...kept.map((row) => row.offset))
    const byId = new Map(events.map((event) => [event.id, event]))
    for (const row of scoped) {
      if (row.event.kind !== "meta" || row.offset < low || row.offset > high) continue
      byId.set(row.event.id, row.event)
    }
    events.splice(0, events.length, ...byId.values())
  }
  // Where the next click starts: the dropped part of this window when it held more than a page,
  // otherwise the window's own first record.
  const truncated = start > 0 && kept.length > 0
  const nextEnd = truncated ? Math.min(...kept.map((row) => row.offset)) : entries.previousEnd ?? 0
  // The branch anchor must name the parent of the OLDEST ROW THIS PAGE SHOWS, not the parent of the
  // window's oldest row. With `limit` below one window the two differ by exactly the turns this page
  // dropped, and carrying the window's anchor excluded those dropped turns from the next window's
  // branch walk, so they were never shown and never counted: turns u2/u3/u6/u7 vanished with
  // limit=1 (XTRM-1225 review, M4). The parent of the first kept row keeps them on the branch.
  const firstKept = truncated ? kept.reduce((low, row) => row.offset < low.offset ? row : low) : null
  const anchorNext = truncated ? firstKept?.parentId ?? null : branch?.branchParent ?? null
  if (nextEnd) bounded.push([id, nextEnd, anchorNext])
  const earlier = encodeHistory(view, bounded)
  return { events, earlier, hasEarlier: earlier !== null, earlierTurns: start }
}

export interface ThreadQuery {
  scope: "branch" | "all"
  limit?: number
  before?: number | string | null
  since?: number | null
  revision?: string | null
  /**
   * The agents the pane or window scope shows. Omitted (or null) means the whole session.
   * An empty list is a scope that currently matches no agent: an empty thread, not the session's.
   */
  agentIds?: readonly string[] | null
}

/** Short stable tag of an agent set; part of the revision so a changed set reloads the window. */
function agentSetTag(ids: readonly string[]): string {
  let hash = 0x811c9dc5
  for (const char of ids.join(",")) {
    hash ^= char.charCodeAt(0)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(36)
}

/**
 * The view of one (display scope, agent set): the session's sorted events filtered once per
 * counter. Both the channel filter and the agent filter run here and nowhere else.
 */
function viewOf(cache: SessionCache, scope: "branch" | "all", agentIds: readonly string[] | null): ScopeView {
  const sorted = sortedEvents(cache)
  const ids = agentIds ? [...agentIds].sort() : null
  const tag = ids ? agentSetTag(ids) : ""
  const key = `${scope}|${tag}`
  const known = cache.views.get(key)
  if (known && known.counter === cache.counter && known.base === cache.revision && known.sorted === sorted) {
    cache.views.delete(key)
    cache.views.set(key, known)
    return known
  }
  const inScope = ids ? new Set(ids) : null
  const filtered = sorted.filter(
    (event) => (scope === "all" || channelEvent(event)) && (!inScope || inScope.has(event.agentId)),
  )
  const view: ScopeView = {
    counter: cache.counter,
    base: cache.revision,
    scope,
    revision: tag ? `${cache.revision}~${tag}` : cache.revision,
    sorted,
    filtered,
    pages: new Map(),
    agentIds: ids,
  }
  cache.views.delete(key)
  cache.views.set(key, view)
  if (cache.views.size > VIEWS_MAX) {
    const oldest = cache.views.keys().next().value
    if (oldest !== undefined) cache.views.delete(oldest)
  }
  return view
}

export function cachedThread(
  session: { name: string; serverId: string; agents: ViewerAgent[]; version: string; capturedAt: number },
  query: ThreadQuery,
): ThreadPayload & { reset?: boolean; unchanged?: boolean } {
  const cache = sessionOf(session.name)
  timed("transcriptDelta", () => rebuild(cache, session.agents))
  const limit = Math.min(MAX_TURNS, Math.max(1, query.limit ?? DEFAULT_TURNS))
  const view = viewOf(cache, query.scope, query.agentIds ?? null)
  const reset = query.revision != null && query.revision !== view.revision

  let result: ThreadPayload & { reset?: boolean; unchanged?: boolean }
  if (query.before != null || query.since == null || reset) {
    // The memoized page is shared between requests: copy before stamping per-request fields.
    const older = !reset && typeof query.before === "string"
      ? timed("transcriptDelta", () => backfill(cache, view, session.agents, query.scope, query.before as string, limit))
      : null
    if (older) {
      result = { session: session.name, serverId: session.serverId, agents: session.agents, version: session.version, capturedAt: session.capturedAt, cursor: cache.counter, revision: view.revision, ...older }
    } else {
      const before = !reset && typeof query.before === "number" ? query.before : null
      result = { ...page(cache, view, session.serverId, query.scope, limit, before) }
      if (reset || typeof query.before === "string") result.reset = true
    }
  } else {
    const since = query.since
    const fresh =
      since === cache.counter ? [] : view.filtered.filter((event) => cursorOf(cache, event) > since)
    result = {
      session: session.name,
      serverId: session.serverId,
      version: session.version,
      agents: session.agents,
      capturedAt: Date.now(),
      events: fresh,
      cursor: cache.counter,
      revision: view.revision,
      hasEarlier: false,
      earlier: null,
      earlierTurns: 0,
      unchanged: fresh.length === 0,
    }
    if (since > cache.counter) {
      result = { ...page(cache, view, session.serverId, query.scope, limit, null) }
      result.reset = true
    }
  }

  result.session = session.name
  result.version = session.version
  result.agents = session.agents
  result.capturedAt = session.capturedAt
  // The specialist lifecycle rows of this scope's dispatchers (docs/design/specialist-events.md).
  // Read from the pane state discovery keeps: a map walk, not a transcript read. The dispatcher's
  // name is already stamped there by the scan that produced the rows (XTRM-1208 review: one source
  // of truth, not two), so nothing is re-stamped here.
  const inScope = query.agentIds ? session.agents.filter((agent) => query.agentIds?.includes(agent.id)) : session.agents
  result.specialists = specialistEventsFor(inScope.map((agent) => agent.paneId))
  // Records no window can hold: name them on the payload rather than let them vanish, so the view
  // can say a message exists and is not shown instead of showing a shorter thread (XTRM-1225, B1).
  // The count comes from the reader's own per-file accounting, the same source /api/health reads,
  // so the page cannot report fewer records than the process counted (XTRM-1225 seconder round).
  const skippedFiles = new Set<string>()
  const skipped: { records: number; bytes: number; partial?: boolean } = { records: 0, bytes: 0 }
  for (const agent of inScope) {
    if (!agent.sessionFile || skippedFiles.has(agent.sessionFile)) continue
    skippedFiles.add(agent.sessionFile)
    const lost = skipStatsFor(agent.sessionFile)
    skipped.records += lost.records
    skipped.bytes += lost.bytes
    // The accounting above already carries the predicate, so the flag comes from the same object
    // the counts did rather than from a second lookup of the same file (XTRM-1225, round 11).
    if (lost.partial) skipped.partial = true
  }
  if (skipped.records) result.skipped = skipped
  else delete result.skipped
  // Views/pages index the same objects; the charge includes their reference arrays, not duplicate contents.
  const indexBytes = cache.events.size * (64 + cache.views.size * 16)
    + [...cache.views.values()].reduce((sum, view) => sum + [...view.pages.values()].reduce((cost, page) => cost + 512 + 8 * page.events.length, 0), 0)
  retain(sessionKey(session.name), cache, 1024 + indexBytes + [...cache.agents.values()].reduce((sum, a) => sum + a.bytes, 0))
  return result
}

/**
 * Drop everything the current discovery no longer contains (XTRM-1109, PR #512 review, Low).
 *
 * Both caches are keyed by a live thing: an agent id that exists while its pane exists, a session name
 * that exists while its tmux session does. Without this they only grew: every pane that ever appeared
 * kept its parsed events for the life of the process, which on a long-running server is every agent the
 * operator has opened and closed all day. Pruning on each discovery keeps the cache proportional to what
 * is actually on screen.
 */
/** Consecutive discoveries a key has been absent from, so one transient empty listing cannot drop it. */
const misses = new Map<string, number>()

function absent(key: string, drop: () => void): boolean {
  const seen = (misses.get(key) ?? 0) + 1
  if (seen < 2) {
    misses.set(key, seen)
    return false
  }
  misses.delete(key)
  drop()
  return true
}

export function pruneCaches(_agentIds: Set<string>, sessionNames: Set<string>): number {
  let dropped = 0
  for (const name of sessionNames) misses.delete(`s:${name}`)
  for (const key of retainedKeys("thread:")) {
    const name = key.slice("thread:".length)
    if (sessionNames.has(name)) continue
    if (absent(`s:${name}`, () => forget(key))) dropped += 1
  }
  return dropped
}

export function cachedKeys(): { agents: string[]; sessions: string[] } {
  const sessions = retainedKeys("thread:").map((key) => key.slice("thread:".length))
  const agents = new Set(sessions.flatMap((name) => [...(retained<SessionCache>(sessionKey(name))?.agents.keys() ?? [])]))
  return { agents: [...agents], sessions }
}

export function invalidateThread(name: string) {
  forget(sessionKey(name))
}
