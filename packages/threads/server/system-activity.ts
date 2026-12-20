import type { SystemEvent, SystemEventKind } from "../src/shared/system-events.ts"
import type { ViewerAgent, ViewerSession } from "../src/shared/types.ts"
import { pullTarget, REPO } from "../src/lib/reference-syntax.ts"
import { githubPausedUntil, pullActivity, branchPulls, type FeedEntry, type PullActivityWire } from "./pickers.ts"

const MAX_LINKS = 8
const MAX_EVENTS = 64
const MAX_CACHE = 160
const REFRESH_MS = 60_000
const MAX_CONCURRENT = 4
/** A failing source waits REFRESH_MS doubled per consecutive failure, up to this bound (XTRM-1365). */
const MAX_BACKOFF_MS = 16 * REFRESH_MS
/** A pane counts as on screen this long after a viewer last asked for its thread (XTRM-1365). */
export const VIEW_TTL_MS = 90_000

type Json = Record<string, unknown>
const record = (value: unknown): Json => value && typeof value === "object" && !Array.isArray(value) ? value as Json : {}
const string = (value: unknown): string | null => typeof value === "string" && value.length ? value : null
const login = (value: unknown): string | null => string(record(value).login)
const at = (value: unknown): number | null => {
  const parsed = typeof value === "string" ? Date.parse(value) : NaN
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null
}
const sha = (value: unknown): string | null => typeof value === "string" && /^[a-f\d]{40}$/i.test(value) ? value.toLowerCase() : null

/** The reviewer publishes a structured PR Review Verdict section. Match both PR and the actual
 * GitHub review commit. A prose mention of PASS, an ordinary approval, or a stale mismatched
 * declaration is not a structured verdict. */
export function pinnedVerdict(body: unknown, number: number, commit: string | null): "PASS" | "FAIL" | null {
  if (typeof body !== "string" || !commit) return null
  const block = /^## PR Review Verdict[^\n]*\n([\s\S]*?)(?=^#{1,2} |(?![\s\S]))/m.exec(body.replace(/\r\n/g, "\n"))?.[1]
  if (!block) return null
  const verdict = /^- Verdict: (PASS|FAIL)\s*$/m.exec(block)?.[1]
  const target = /^- PR \/ head reviewed: #(\d+) @ ([a-f\d]{40})\s*$/im.exec(block)
  return (verdict === "PASS" || verdict === "FAIL") && target && Number(target[1]) === number && target[2]?.toLowerCase() === commit ? verdict : null
}

/** REST clocks are event-specific; never substitute updated_at or observation time. */
export function githubSystemEvents(repository: string, number: number, wire: PullActivityWire): SystemEvent[] {
  const ref = `${repository}#${number}`
  const url = `https://github.com/${repository}/pull/${number}`
  const pr = record(wire.pull)
  if (pr.number !== number || typeof pr.html_url !== "string" || pr.html_url.toLowerCase() !== url.toLowerCase()) return []
  const title = string(pr.title) ?? undefined
  const currentHead = sha(record(pr.head).sha)
  const rows: SystemEvent[] = []
  const add = (kind: SystemEventKind, id: string, time: unknown, actor: string | null, extra: Partial<SystemEvent> = {}) => {
    const timestamp = at(time)
    if (timestamp === null) return
    rows.push({ id: `github:${ref}:${id}`, source: "github", kind, at: timestamp, actor, ref, title, url, ...extra })
  }
  add("pr.opened", "opened", pr.created_at, login(pr.user))
  // Timeline transitions retain per-event identity and actor; the pull snapshot supplies merge
  // and a fallback close only where the actual historical transition is not present.
  const timeline = wire.timeline.map(record)
  const hasClose = timeline.some(entry => entry.event === "closed" && at(entry.created_at) === at(pr.closed_at))
  if (pr.merged_at) add("pr.merged", "merged", pr.merged_at, login(pr.merged_by), { detail: string(record(pr.base).ref) ? `Target: ${record(pr.base).ref}` : undefined })
  else if (!hasClose && pr.state === "closed") add("pr.closed", `closed:${at(pr.closed_at)}`, pr.closed_at, null)
  const actions: Record<string, SystemEventKind> = { reopened: "pr.reopened", ready_for_review: "pr.ready", convert_to_draft: "pr.draft", closed: "pr.closed" }
  for (const entry of timeline) {
    const kind = typeof entry.event === "string" ? actions[entry.event] : undefined
    if (!kind || typeof entry.id !== "number") continue
    if (kind === "pr.closed" && pr.merged_at && at(entry.created_at) !== null && (at(entry.created_at) === at(pr.merged_at) || at(entry.created_at) === at(pr.closed_at))) continue
    // Keep the terminal close identity stable when a previously unavailable timeline recovers.
    const id = kind === "pr.closed" ? `closed:${at(entry.created_at)}` : `transition:${entry.id}`
    add(kind, id, entry.created_at, login(entry.actor))
  }
  for (const item of wire.reviews.map(record)) {
    if (typeof item.id !== "number" || (item.state !== "APPROVED" && item.state !== "CHANGES_REQUESTED")) continue
    const commit = sha(item.commit_id)
    const verdict = pinnedVerdict(item.body, number, commit)
    const kind = verdict === "PASS" && item.state === "APPROVED" ? "review.pass" : verdict === "FAIL" && item.state === "CHANGES_REQUESTED" ? "review.fail" : item.state === "APPROVED" ? "review.approved" : "review.changes_requested"
    add(kind, `review:${item.id}`, item.submitted_at, login(item.user), { commit: commit ?? undefined,
      previousHead: Boolean(commit && currentHead && commit !== currentHead), url: `${url}#pullrequestreview-${item.id}` })
  }
  return rows
}

const JOURNAL: Record<string, { kind: SystemEventKind; secondary?: boolean }> = {
  blocker: { kind: "journal.blocker" }, handoff: { kind: "journal.handoff" }, milestone: { kind: "journal.milestone" }, result: { kind: "journal.result" },
  checkpoint: { kind: "journal.checkpoint", secondary: true }, note: { kind: "journal.note", secondary: true }, finding: { kind: "journal.finding", secondary: true },
  decision: { kind: "journal.decision", secondary: true }, compaction: { kind: "journal.compaction", secondary: true }, cancel: { kind: "journal.cancel", secondary: true },
}

export function journalSystemEvents(agent: ViewerAgent, entries: readonly FeedEntry[]): SystemEvent[] {
  const activations = new Set((agent.specialists ?? []).map(activation => activation.id))
  return entries.flatMap(entry => {
    const view = entry.kind ? JOURNAL[entry.kind] : undefined
    const assigned = entry.activationId ? activations.has(entry.activationId) : Boolean(agent.holder && entry.participantId === agent.holder)
    if (!assigned || !view || !entry.id || !entry.issueRef || !Number.isFinite(entry.createdAt) || entry.createdAt <= 0 || entry.unreadable) return []
    return [{ id: `substrate:${entry.id}`, source: "substrate" as const, ...view, at: entry.createdAt, actor: entry.participantId, ref: entry.issueRef, detail: entry.summary ?? undefined }]
  })
}

/** Bounded, non-blocking cache shared by all scopes. Nothing is fetched by message rendering.
 * Retain the last successful value on transient source failure; each refresh uses exact event IDs. */
type Cache = { checked: number; events: SystemEvent[]; pending?: boolean; failures?: number }
const prCache = new Map<string, Cache>()
const branchCache = new Map<string, { checked: number; refs: string[]; pending?: boolean; failures?: number }>()
const known = new Map<string, string[]>()
const journals = new Map<string, SystemEvent[]>()
/** [serverId, session, agent id or "*" for a whole-session view] → when a viewer last read it. */
const viewed = new Map<string, number>()
let inFlight = 0
let generation = 0

export function resetSystemActivity() {
  generation += 1
  prCache.clear(); branchCache.clear(); known.clear(); journals.clear(); viewed.clear(); inFlight = 0
}

/** A viewer read this session's thread for these agents (`null`: the whole session). Only panes read
 * within VIEW_TTL_MS start GitHub reads; every other pane keeps what is already cached (XTRM-1365). */
export function noteViewed(session: Pick<ViewerSession, "serverId" | "name">, agentIds: readonly string[] | null) {
  const now = Date.now()
  for (const id of agentIds ?? ["*"]) boundedSet(viewed, JSON.stringify([session.serverId, session.name, id]), now)
}
function onScreen(session: ViewerSession, agent: ViewerAgent, now: number): boolean {
  const at = Math.max(viewed.get(JSON.stringify([session.serverId, session.name, "*"])) ?? 0, viewed.get(JSON.stringify([session.serverId, session.name, agent.id])) ?? 0)
  return now - at < VIEW_TTL_MS
}

function boundedSet<T>(map: Map<string, T>, key: string, value: T) {
  map.delete(key); map.set(key, value)
  if (map.size > MAX_CACHE) map.delete(map.keys().next().value!)
}
function start<T extends { checked: number; pending?: boolean; failures?: number }>(map: Map<string, T>, key: string, initial: T, load: () => Promise<Partial<T>>) {
  const now = Date.now()
  const prev = map.get(key) ?? initial
  const wait = Math.min(MAX_BACKOFF_MS, REFRESH_MS * 2 ** (prev.failures ?? 0))
  // During a rate-limit pause nothing starts, and the pause is not counted as this source failing.
  if (prev.pending || now - prev.checked < wait || inFlight >= MAX_CONCURRENT || githubPausedUntil()) return
  const epoch = generation
  inFlight++
  boundedSet(map, key, { ...prev, checked: now, pending: true })
  void load().then(next => {
    if (generation === epoch) boundedSet(map, key, { ...prev, ...next, checked: Date.now(), pending: false, failures: 0 })
  }).catch(() => {
    if (generation === epoch) boundedSet(map, key, { ...prev, checked: Date.now(), pending: false, failures: Math.min(4, (prev.failures ?? 0) + 1) })
  }).finally(() => { if (generation === epoch) inFlight-- })
}

function prRef(repository: string, number: number): string | null {
  const target = pullTarget(`${repository}#${number}`, null)
  return target ? `${target.repository}#${target.number}` : null
}
function linked(agent: ViewerAgent): string[] {
  return [agent.issueNow, ...(agent.specialists ?? []).map(activation => activation.issueNow)].flatMap(issue => {
    const pr = issue?.pr
    const ref = pr ? prRef(pr.repository, pr.number) : null
    return ref ? [ref] : []
  })
}
function branchIdentity(agent: ViewerAgent): string | null {
  const repository = agent.githubRepo?.toLowerCase(), branch = agent.branch
  return repository && REPO.test(repository) && agent.worktree && branch && branch.length <= 255 && !/[\x00-\x1f]/.test(branch) ? `${repository}\n${branch}` : null
}
function identity(session: ViewerSession, agent: ViewerAgent): string {
  return JSON.stringify([session.serverId, session.generation, session.name, agent.paneId, agent.sessionId, agent.sessionFile, agent.panePid])
}

export function attachSystemActivity(sessions: readonly ViewerSession[], entries: readonly FeedEntry[]) {
  // First collect known links for every agent; PR reads get priority over optional branch discovery.
  const now = Date.now()
  const jobs = sessions.flatMap(session => session.agents.map(agent => {
    const key = identity(session, agent)
    const branch = branchIdentity(agent)
    const refs = [...new Set([...linked(agent), ...(branch ? branchCache.get(branch)?.refs ?? [] : []), ...(known.get(key) ?? [])])].slice(0, MAX_LINKS)
    if (refs.length) boundedSet(known, key, refs)
    return { agent, key, refs, branch, visible: onScreen(session, agent, now) }
  }))
  // Least-recently checked first: a large fleet cannot starve the later panes or
  // branch discovery by continually refreshing the first four linked pulls.
  const work = new Map<string, { checked: number; run: () => void }>()
  for (const { agent, key, refs, branch, visible } of jobs) {
    // A pane nobody is looking at attaches what is cached and starts no GitHub read (XTRM-1365).
    if (visible) for (const ref of refs) {
      const target = pullTarget(ref, null)!
      work.set(`pr:${ref}`, { checked: prCache.get(ref)?.checked ?? 0, run: () => start(prCache, ref, { checked: 0, events: [] }, async () => {
        const wire = await pullActivity(target.repository, target.number)
        const rows = githubSystemEvents(target.repository, target.number, wire)
        if (!rows.length) throw new Error("PR activity identity not verified")
        const events = new Map((prCache.get(ref)?.events ?? []).map(row => [row.id, row]))
        for (const row of rows) events.set(row.id, row)
        // If a review fell out of the endpoint's bounded pages, retain it as history,
        // but refresh its head-relative marker from the current authoritative PR head.
        const currentHead = sha(record(record(wire.pull).head).sha)
        if (currentHead) for (const row of events.values()) {
          if (row.commit && row.previousHead !== (row.commit !== currentHead)) events.set(row.id, { ...row, previousHead: row.commit !== currentHead })
        }
        return { events: [...events.values()].sort((a, b) => b.at - a.at).slice(0, MAX_EVENTS) }
      }) })
    }
    if (visible && branch) {
      const [repository, name] = branch.split("\n") as [string, string]
      work.set(`branch:${branch}`, { checked: branchCache.get(branch)?.checked ?? 0, run: () => start(branchCache, branch, { checked: 0, refs: [] }, async () => ({ refs: (await branchPulls(repository, name)).flatMap(number => prRef(repository, number) ?? []).slice(0, MAX_LINKS) })) })
    }
    const journal = [...new Map([...(journals.get(key) ?? []), ...journalSystemEvents(agent, entries)].map(row => [row.id, row])).values()].sort((a, b) => b.at - a.at).slice(0, MAX_EVENTS)
    if (journal.length) boundedSet(journals, key, journal)
    const rows = [...journal, ...refs.flatMap(ref => prCache.get(ref)?.events ?? [])]
    const events = [...new Map(rows.map(row => [row.id, row])).values()].sort((a, b) => b.at - a.at || a.id.localeCompare(b.id)).slice(0, MAX_EVENTS)
    if (events.length) agent.systemEvents = events
  }
  for (const job of [...work.values()].sort((a, b) => a.checked - b.checked)) job.run()
}
