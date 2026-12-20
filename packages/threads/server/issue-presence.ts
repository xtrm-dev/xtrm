import { attachSystemActivity, resetSystemActivity } from "./system-activity.ts"
import type { IssueNow, ViewerSession } from "../src/shared/types.ts"
import { issueInfo, journalFeed, livePrState, mainRootOf, projects, type FeedEntry, type GhPrState, type IssueClaim, type IssueInfo, type IssuePr } from "./pickers.ts"

/**
 * The Substrate issue each live agent holds (a claim) or last journaled, for the sidebar's third line.
 *
 * `sb` is remote over ssh here (~830 ms a call), so this reads three cached bulk sources instead of asking
 * per pane: one journal feed (which participant touched which issue), one issue list (ref → title), and —
 * because the CLI has no list-by-holder verb — one `issue show` per candidate ref for the claim itself
 * (`issue query` rows carry `claimState` without the holder). The snapshot is refreshed in the background
 * on the discovery poll; the discovery pass only attaches the last one.
 */

/** Read on each check so a test can shorten the window without re-importing the module. */
function refreshMs(): number {
  return Number(process.env.THREADS_ISSUE_PRESENCE_REFRESH_MS ?? 20_000)
}
const PROJECT_TTL_MS = 5 * 60_000

type Presence = { byHolder: Map<string, IssueNow>; byActivation: Map<string, IssueNow>; feed?: FeedEntry[] }

let snapshot: { at: number; value: Presence | null } = { at: 0, value: null }
let refreshing: Promise<void> | null = null
let projectCache: { at: number; id: string | null } = { at: 0, id: null }

/** Tests: forget the snapshot, the project lookup and the in-flight refresh. */
export function resetIssuePresence(): void {
  resetSystemActivity()
  snapshot = { at: 0, value: null }
  refreshing = null
  projectCache = { at: 0, id: null }
}

function prOf(pr: IssuePr | null, live: GhPrState | null): IssueNow["pr"] {
  if (!pr || !pr.number) return null
  if (live) return { repository: pr.repository, number: pr.number, state: live.state, draft: live.draft, verified: true, url: live.url ?? pr.url }
  const state = pr.mergedAt !== null || pr.state === "merged" ? "merged" : pr.state === "closed" ? "closed" : "open"
  return { repository: pr.repository, number: pr.number, state, draft: false, verified: pr.stateSource === "observed", url: pr.url }
}

function isLive(claim: IssueClaim | null, now: number): claim is IssueClaim {
  if (!claim) return false
  if (claim.releasedAt) return false
  return claim.expiresAt === null || claim.expiresAt > now
}

async function projectFor(): Promise<string | null> {
  if (Date.now() - projectCache.at < PROJECT_TTL_MS) return projectCache.id
  const root = await mainRootOf(process.cwd()).catch(() => null)
  if (root === null) return null // lookup failed: do not cache the failure for PROJECT_TTL_MS; the picker backoff governs retry
  let all: Awaited<ReturnType<typeof projects>>
  try {
    all = await projects()
  } catch {
    return null // same: a failed read is not a "no matching project" answer worth caching for 5 min
  }
  const hit = all.find((project) => project.gitRoots.includes(root))
  projectCache = { at: Date.now(), id: hit?.id ?? null }
  return projectCache.id
}

function latest(entries: readonly FeedEntry[], key: (entry: FeedEntry) => string | null): Map<string, FeedEntry> {
  const out = new Map<string, FeedEntry>()
  for (const entry of entries) {
    const k = key(entry)
    if (!k || !entry.issueRef) continue
    const held = out.get(k)
    if (!held || entry.createdAt > held.createdAt) out.set(k, entry)
  }
  return out
}

/** Holders and activations that have a live pane in this discovery pass. */
type Live = { holders: ReadonlySet<string>; activations: ReadonlySet<string> }

async function load(extraRefs: readonly string[], live: Live): Promise<Presence> {
  const empty: Presence = { byHolder: new Map(), byActivation: new Map() }
  const projectId = await projectFor()
  if (!projectId) return empty
  const feed = await journalFeed(projectId)
  const latestByHolder = latest(feed, (entry) => entry.participantId)
  const latestByActivation = latest(feed, (entry) => entry.activationId)

  const candidates = new Set<string>(extraRefs)
  for (const entry of latestByHolder.values()) candidates.add(entry.issueRef)
  for (const entry of latestByActivation.values()) candidates.add(entry.issueRef)
  const infos = new Map<string, IssueInfo>()
  // Each `issue show` is one ssh round trip through `sb`; four at a time keeps the server from refusing
  // connections when many candidates appear at once (measured: a 30-wide burst returned empty titles).
  const queue = [...candidates]
  await Promise.all(
    Array.from({ length: Math.min(4, queue.length) }, async () => {
      for (let ref = queue.shift(); ref !== undefined; ref = queue.shift()) {
        infos.set(ref, await issueInfo(ref).catch(() => ({ title: "", claim: null, pr: null })))
      }
    }),
  )
  const now = Date.now()
  const claimByHolder = new Map<string, string>()
  const claimByActivation = new Map<string, string>()
  for (const [ref, info] of infos) {
    const claim: IssueClaim | null = info.claim
    if (!isLive(claim, now)) continue
    if (claim.holder) claimByHolder.set(claim.holder, ref)
    if (claim.activationId) claimByActivation.set(claim.activationId, ref)
  }

  // Substrate's own state is `observed` when its reconciler read GitHub; an `assumed` link (written "open"
  // at PR creation) is read again from `gh` here, so the badge shows the PR's actual state now. Only for
  // issues a live pane shows (XTRM-1365): a holder that journaled once and has no pane costs no gh call.
  const shown = new Set<string>(extraRefs)
  for (const holder of live.holders) {
    const ref = claimByHolder.get(holder) ?? latestByHolder.get(holder)?.issueRef
    if (ref) shown.add(ref)
  }
  for (const activation of live.activations) {
    const ref = claimByActivation.get(activation) ?? latestByActivation.get(activation)?.issueRef
    if (ref) shown.add(ref)
  }
  const lives = new Map<string, GhPrState | null>()
  const prQueue = [...infos].flatMap(([ref, info]) => (shown.has(ref) && info.pr && info.pr.number && info.pr.stateSource !== "observed" ? [{ ref, pr: info.pr }] : []))
  await Promise.all(
    Array.from({ length: Math.min(4, prQueue.length) }, async () => {
      for (let job = prQueue.shift(); job !== undefined; job = prQueue.shift()) {
        lives.set(job.ref, await livePrState(job.pr.repository, job.pr.number))
      }
    }),
  )
  const titleOf = (ref: string) => infos.get(ref)?.title ?? ""
  const prFor = (ref: string) => prOf(infos.get(ref)?.pr ?? null, lives.get(ref) ?? null)

  const byHolder = new Map<string, IssueNow>()
  for (const holder of new Set([...latestByHolder.keys(), ...claimByHolder.keys()])) {
    const claimRef = claimByHolder.get(holder)
    const ref = claimRef ?? latestByHolder.get(holder)?.issueRef
    if (!ref) continue
    byHolder.set(holder, { ref, title: titleOf(ref), state: claimRef ? "claim" : "journal", ...(prFor(ref) ? { pr: prFor(ref) } : {}) })
  }

  const byActivation = new Map<string, IssueNow>()
  for (const activation of new Set([...latestByActivation.keys(), ...claimByActivation.keys()])) {
    const claimRef = claimByActivation.get(activation)
    const ref = claimRef ?? latestByActivation.get(activation)?.issueRef
    if (!ref) continue
    byActivation.set(activation, { ref, title: titleOf(ref), state: claimRef ? "claim" : "journal", ...(prFor(ref) ? { pr: prFor(ref) } : {}) })
  }

  // Sticky: an issue seen once stays until a newer claim or journal entry replaces it (operator,
  // 2026-12-15). A claim that expires with nothing journaled after it would otherwise empty the line.
  const previous = snapshot.value
  for (const [holder, earlier] of previous?.byHolder ?? []) {
    if (!byHolder.has(holder)) byHolder.set(holder, earlier)
  }
  for (const [activation, earlier] of previous?.byActivation ?? []) {
    if (!byActivation.has(activation)) byActivation.set(activation, earlier)
  }

  return { byHolder, byActivation, feed }
}

function refresh(extraRefs: readonly string[], live: Live): Promise<void> {
  if (!refreshing) {
    refreshing = load(extraRefs, live)
      .then((value) => {
        snapshot = { at: Date.now(), value }
      })
      .catch(() => {
        // Remember the failure for one refresh window: a first load that fails leaves an empty
        // snapshot instead of making every discovery pass wait on the same unavailable `sb`.
        snapshot = { at: Date.now(), value: snapshot.value ?? { byHolder: new Map(), byActivation: new Map() } }
      })
      .finally(() => {
        refreshing = null
      })
  }
  return refreshing
}

function attach(sessions: readonly ViewerSession[], presence: Presence): void {
  for (const session of sessions) {
    for (const agent of session.agents) {
      if (agent.holder) {
        const found = presence.byHolder.get(agent.holder)
        if (found) agent.issueNow = found
      }
      for (const activation of agent.specialists ?? []) {
        const found = presence.byActivation.get(activation.id)
        if (found) activation.issueNow = found
      }
    }
  }
  attachSystemActivity(sessions, presence.feed ?? [])
}

/**
 * Attach the presence snapshot to a discovery pass. The first pass waits for one load; later passes
 * attach the last snapshot and refresh in the background when it has aged past refreshMs(), so a slow ssh
 * read never delays the sessions payload.
 */
export async function applyIssuePresence(sessions: readonly ViewerSession[]): Promise<void> {
  const extraRefs = [
    ...new Set(
      sessions.flatMap((session) =>
        session.agents.map((agent) => agent.issue).filter((ref): ref is string => typeof ref === "string" && ref.length > 0),
      ),
    ),
  ]
  const live: Live = {
    holders: new Set(sessions.flatMap((session) => session.agents.flatMap((agent) => (agent.holder ? [agent.holder] : [])))),
    activations: new Set(sessions.flatMap((session) => session.agents.flatMap((agent) => (agent.specialists ?? []).map((activation) => activation.id)))),
  }
  const fresh = snapshot.value !== null && Date.now() - snapshot.at < refreshMs()
  if (fresh) {
    attach(sessions, snapshot.value as Presence)
    return
  }
  if (snapshot.value === null) {
    await refresh(extraRefs, live)
    if (snapshot.value) attach(sessions, snapshot.value)
    return
  }
  void refresh(extraRefs, live)
  attach(sessions, snapshot.value)
}

