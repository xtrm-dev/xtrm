import type { ViewerAgent, ViewerEvent, ViewerSession } from "@/shared/types"
import { displayAgentName } from "./format.ts"

/**
 * What the thread shows. The sidebar levels are real entities:
 * - session: the combined thread of every agent in a tmux session (the Channel)
 * - window:  only the agents of one window, on the same settle-time timeline
 * - pane:    one agent
 *
 * The scope filters the session payload. The URL can also name the host that owns the session.
 */
type ScopeLocation = { host?: string; tmuxServer?: string }

export type Scope = ScopeLocation & (
  | { kind: "session"; session: string }
  /** `windowId` is the stable tmux id (@N); `window` is the current index, for display. */
  | { kind: "window"; session: string; window: number | null; windowId?: string | null }
  /** `window` is where the pane was last seen; it is the fallback when the pane vanishes. */
  | { kind: "pane"; session: string; window: number | null; windowId?: string | null; paneId: string }
)

// ---------------------------------------------------------------------------
// URL: ?[h=<host>&][t=<tmux-socket>&]s=<session>[&w=<windowId>[&p=<paneId>]]
//   ?s=xx                    session scope
//   ?s=xx&w=%403             window scope (tmux window id @3, percent-encoded)
//   ?s=xx&w=%403&p=%2512     pane scope (pane id %12)
// Old URLs with an index (?s=xx&w=2) still parse; the first poll resolves and rewrites them.
// A pane scope without a window (?s=xx&p=%2512) is accepted; its fallback is the session.
// ---------------------------------------------------------------------------

const PANE_ID = /^%\d+$/

export function parseScope(search: string): Scope | null {
  const params = new URLSearchParams(search)
  const session = params.get("s")
  if (!session) return null
  const host = params.get("h")
  const tmuxServer = params.get("t")
  const target = { session, ...(host === null ? {} : { host }), ...(tmuxServer === null ? {} : { tmuxServer }) }
  const rawWindow = params.get("w")
  const windowId = rawWindow !== null && /^@\d+$/.test(rawWindow) ? rawWindow : null
  const window = rawWindow !== null && /^\d+$/.test(rawWindow) ? Number(rawWindow) : null
  const paneId = params.get("p")
  if (paneId !== null && PANE_ID.test(paneId)) {
    return windowId
      ? { kind: "pane", ...target, window, windowId, paneId }
      : { kind: "pane", ...target, window, paneId }
  }
  if (window !== null || windowId !== null) {
    return windowId ? { kind: "window", ...target, window, windowId } : { kind: "window", ...target, window }
  }
  return { kind: "session", ...target }
}

export function serialiseScope(scope: Scope): string {
  const params = new URLSearchParams()
  if (scope.host !== undefined) params.set("h", scope.host)
  if (scope.tmuxServer !== undefined) params.set("t", scope.tmuxServer)
  params.set("s", scope.session)
  if (scope.kind === "window") {
    if (scope.windowId) params.set("w", scope.windowId)
    else if (scope.window !== null) params.set("w", String(scope.window))
  }
  if (scope.kind === "pane") {
    if (scope.windowId) params.set("w", scope.windowId)
    else if (scope.window !== null) params.set("w", String(scope.window))
    params.set("p", scope.paneId)
  }
  return `?${params.toString()}`
}

export function scopeForAgent(agent: ViewerAgent): Scope {
  const location = agent.host && agent.tmuxServer ? { host: agent.host, tmuxServer: agent.tmuxServer } : {}
  return {
    kind: "pane",
    ...location,
    session: agent.tmuxSession,
    paneId: agent.paneId,
    window: agent.windowIndex,
    windowId: agent.windowId,
  }
}

function windowKey(scope: Extract<Scope, { kind: "window" }>): string {
  return scope.windowId ? `id:${scope.windowId}` : `index:${scope.window}`
}

/**
 * Same target. A pane is identified by its id alone: `window` is only where it was last seen
 * (the fallback), so opening ?s=xx&p=%12 and then clicking pane %12 is not a new selection.
 */
export function sameScope(a: Scope | null, b: Scope | null): boolean {
  if (a === b) return true
  if (!a || !b || a.kind !== b.kind || a.session !== b.session || a.host !== b.host || a.tmuxServer !== b.tmuxServer) return false
  if (a.kind === "window" && b.kind === "window") return windowKey(a) === windowKey(b)
  if (a.kind === "pane" && b.kind === "pane") return a.paneId === b.paneId
  return true
}

/** Same target and same URL: when false, the state (and the address bar) should take the new object. */
export function identicalScope(a: Scope | null, b: Scope | null): boolean {
  if (a === b) return true
  return !!a && !!b && serialiseScope(a) === serialiseScope(b)
}

/** Same target and same current placement: the object a poll should keep. */
export function sameScopeState(a: Scope | null, b: Scope | null): boolean {
  if (a === b) return true
  if (!sameScope(a, b) || !a || !b) return false
  if (a.kind === "session") return true
  const aWindowId = (a as { windowId?: string | null }).windowId
  const bWindowId = (b as { windowId?: string | null }).windowId
  // A reused index is not the same placement; a renumbered window is not the same state.
  if (aWindowId && bWindowId && aWindowId !== bWindowId) return false
  return a.window === (b as typeof a).window
}

/** The sidebar row key of a scope; matches the keys `buildTree` assigns. */
export function scopeRowKey(scope: Scope): string {
  if (scope.kind === "session") return `s:${scope.session}`
  if (scope.kind === "window") return `w:${scope.session}:${scope.windowId || scope.window}`
  return `p:${scope.paneId}`
}

function scopeLocation({ host, tmuxServer }: ScopeLocation): ScopeLocation {
  return { ...(host === undefined ? {} : { host }), ...(tmuxServer === undefined ? {} : { tmuxServer }) }
}

function onScopeServer(session: ViewerSession, scope: ScopeLocation): boolean {
  return (scope.host === undefined || scope.host === session.host) &&
    (scope.tmuxServer === undefined ? session.defaultSocket !== false : scope.tmuxServer === session.tmuxServer)
}

function namesServer(scope: Scope | null): boolean {
  return scope !== null && (scope.host !== undefined || scope.tmuxServer !== undefined)
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

function recency(a: ViewerAgent, b: ViewerAgent): number {
  return (
    b.modifiedAt - a.modifiedAt ||
    a.windowIndex - b.windowIndex ||
    a.paneIndex - b.paneIndex ||
    a.paneId.localeCompare(b.paneId)
  )
}

function inOrder(agents: ViewerAgent[]): ViewerAgent[] {
  return [...agents].sort(
    (a, b) => a.windowIndex - b.windowIndex || a.paneIndex - b.paneIndex || a.paneId.localeCompare(b.paneId),
  )
}

/** The agents a scope shows, in tree order (window index, then pane index). */
export function agentsInScope(sessions: ViewerSession[], scope: Scope | null): ViewerAgent[] {
  if (!scope) return []
  const session = sessions.find((entry) => entry.name === scope.session && onScopeServer(entry, scope))
  if (!session) return []
  const live = session.agents.filter((agent) => agent.paneId)
  if (scope.kind === "session") return inOrder(live)
  if (scope.kind === "window") {
    if (scope.windowId) return inOrder(live.filter((agent) => agent.windowId === scope.windowId))
    return inOrder(live.filter((agent) => agent.windowIndex === scope.window))
  }
  return live.filter((agent) => agent.paneId === scope.paneId)
}

export function eventsInScope(events: ViewerEvent[], agents: ViewerAgent[]): ViewerEvent[] {
  const ids = new Set(agents.map((agent) => agent.id))
  return events.filter((event) => ids.has(event.agentId))
}

/** The scope a fresh page opens on: the preferred session if it has agents, else the first that has. */
export function defaultScope(sessions: ViewerSession[], preferred = "xx", explicitSocket = false): Scope | null {
  const candidates = explicitSocket ? sessions : sessions.filter((session) => session.defaultSocket !== false)
  const pick =
    candidates.find((session) => session.name === preferred && session.agents.length) ??
    candidates.find((session) => session.agents.length)
  return pick ? { kind: "session", session: pick.name } : null
}

/**
 * Keep a scope across polls, and fall back when its target is gone: a vanished pane falls
 * back to its window, a vanished window to its session, a vanished session to the default.
 * A scope that still resolves comes back as the same object, so nothing reloads.
 */
export function resolveScope(current: Scope | null, sessions: ViewerSession[], preferred = "xx"): Scope | null {
  const location = current ? scopeLocation(current) : {}
  const candidates = namesServer(current) ? sessions.filter((session) => onScopeServer(session, location)) : sessions
  let scope: Scope | null = current
  while (scope) {
    const found = agentsInScope(candidates, scope)
    if (found.length) {
      // The pane's own window is the truth; a URL may carry a stale index, and tmux may renumber.
      if (scope.kind === "session") return scope
      const agent = found[0]
      if (scope.window === agent.windowIndex && scope.windowId === agent.windowId) return scope
      return { ...scope, window: agent.windowIndex, windowId: agent.windowId }
    }
    if (scope.kind === "pane") {
      scope =
        scope.windowId
          ? { kind: "window", ...location, session: scope.session, window: null, windowId: scope.windowId }
          : scope.window !== null
            ? { kind: "window", ...location, session: scope.session, window: scope.window, windowId: null }
            : { kind: "session", ...location, session: scope.session }
    } else if (scope.kind === "window") {
      scope = { kind: "session", ...location, session: scope.session }
    } else {
      scope = null
    }
  }
  const fallback = defaultScope(candidates, preferred, current?.tmuxServer !== undefined)
  return fallback && { ...fallback, ...location }
}

/** True when discovery found at least one agent: an empty or failed poll proves nothing about a scope. */
export function hasAgents(sessions: ViewerSession[]): boolean {
  return sessions.some((session) => session.agents.length > 0)
}

/** Polls a scope's target may be absent before the scope degrades along the fallback chain. */
export const SCOPE_GRACE = 3

export interface ScopeTrack {
  scope: Scope | null
  /** Consecutive polls in which the scope's target was absent. */
  absent: number
}

/**
 * Advance the scope by one poll.
 * - A poll with no agents at all (an empty or failed discovery) changes nothing, and does not
 *   count as absence: the last good scope is kept.
 * - A scope whose target is present is kept (a stale window in a pane scope is corrected).
 * - A scope whose target is absent is kept for SCOPE_GRACE - 1 polls, so one poll that drops a
 *   pane or window cannot downgrade it; if the target is back by then, nothing happened.
 *   On the third consecutive absent poll it degrades along the fallback chain.
 * - `requested` (the scope in the URL the page opened with) is read only while there is no scope.
 *   With no last good scope to hold, an unresolvable request falls back at once.
 */
export function trackScope(
  track: ScopeTrack,
  sessions: ViewerSession[],
  requested: Scope | null,
  preferred = "xx",
  grace = SCOPE_GRACE,
): ScopeTrack {
  if (!hasAgents(sessions)) return track
  const want = track.scope ?? requested
  if (want && namesServer(want) && !sessions.some((session) => onScopeServer(session, want))) return { scope: null, absent: 0 }
  if (!want) return { scope: defaultScope(sessions, preferred), absent: 0 }
  if (agentsInScope(sessions, want).length) {
    const resolved = resolveScope(want, sessions, preferred)
    return { scope: track.scope && sameScopeState(resolved, track.scope) ? track.scope : resolved, absent: 0 }
  }
  const absent = track.absent + 1
  if (track.scope && absent < grace) return { scope: track.scope, absent }
  return { scope: resolveScope(want, sessions, preferred), absent: 0 }
}

/**
 * The scope for an address bar that changed under us (Back, Forward, a pasted URL): the URL's
 * scope resolved against what exists now, else the current one. Empty discovery keeps the current scope.
 */
export function scopeFromUrl(search: string, current: Scope | null, sessions: ViewerSession[], preferred = "xx"): Scope | null {
  const requested = parseScope(search)
  if (!hasAgents(sessions) && !namesServer(requested)) return current
  return resolveScope(requested ?? current, sessions, preferred)
}

/** The agent a composer addresses by default: the pane itself, else the most recently active in scope. */
export function defaultTarget(agents: ViewerAgent[], scope: Scope | null): ViewerAgent | null {
  if (!agents.length) return null
  if (scope?.kind === "pane") return agents[0]
  return [...agents].sort(recency)[0]
}

export interface ScopeLabel {
  kind: Scope["kind"]
  title: string
  /** Where the scope sits, plus how many agents it shows. */
  detail: string
  role: string | null
}

/** One step of the top bar's trail: the level it names, and the scope its text navigates to. */
export interface TrailCrumb {
  key: "session" | "window" | "agent"
  label: string
  /** Null on the current page. */
  scope: Scope | null
  title?: string
}

/**
 * The trail from the top level down to the scope (XTRM-1155): session, window, agent.
 *
 * The host is not a step. Its glyph already sits beside the window name in the sidebar, and a full hostname
 * or the words "this machine" above the session name spend the bar's width on something the operator reads
 * once; the operator dropped that step on 2026-11-28, keeping the host cue in the sidebar only.
 */
export function scopeTrail(scope: Scope | null, agents: ViewerAgent[]): TrailCrumb[] {
  if (!scope) return []
  const location = scopeLocation(scope)
  const trail: TrailCrumb[] = []
  trail.push({
    key: "session",
    label: scope.session,
    scope: scope.kind === "session" ? null : { kind: "session", ...location, session: scope.session },
    title: `Session: ${scope.session}`,
  })
  if (scope.kind === "session") return trail
  const index = scope.window ?? agents[0]?.windowIndex ?? null
  const name = agents[0]?.windowName || `window ${index ?? "?"}`
  trail.push({
    key: "window",
    label: name,
    // The stable id rides along when the scope has one: a window renumbered between the click and the
    // next poll would otherwise land the operator on whatever took that index (XTRM-1174 finding 7).
    scope:
      scope.kind === "pane"
        ? { kind: "window", ...location, session: scope.session, window: index, ...(scope.windowId ? { windowId: scope.windowId } : {}) }
        : null,
    title: `Window ${index ?? "?"} of session ${scope.session}`,
  })
  if (scope.kind === "pane") {
    const agent = agents[0]
    trail.push({ key: "agent", label: agent ? displayAgentName(agent.name, agent.repo, agent.provider) : scope.paneId, scope: null, title: agent?.name })
  }
  return trail
}

/** One crumb as the bar renders it: a label, and a click only where there is a scope to go to. */
export interface TrailLink {
  key: string
  label: string
  title?: string
  onClick?: () => void
}

/**
 * The trail as clickable crumbs (XTRM-1155). The leaf gets no `onClick`, so it renders as text with
 * `aria-current="page"`; every step above it hands its own scope back to `onSelect`.
 */
export function trailCrumbs(trail: TrailCrumb[], onSelect: (scope: Scope) => void): TrailLink[] {
  return trail.map((step) => {
    const target = step.scope
    return { key: step.key, label: step.label, title: step.title, onClick: target ? () => onSelect(target) : undefined }
  })
}

export function describeScope(scope: Scope | null, agents: ViewerAgent[]): ScopeLabel | null {
  if (!scope) return null
  const count = `${agents.length} ${agents.length === 1 ? "agent" : "agents"}`
  if (scope.kind === "session") return { kind: "session", title: scope.session, detail: `session · ${count}`, role: null }
  if (scope.kind === "window") {
    const index = scope.window ?? agents[0]?.windowIndex ?? null
    const name = agents[0]?.windowName || `window ${index ?? "?"}`
    return { kind: "window", title: name, detail: `${scope.session} · window ${index ?? "?"} · ${count}`, role: null }
  }
  const agent = agents[0]
  const place = agent ? `${scope.session} · ${agent.windowName || `window ${agent.windowIndex}`}` : scope.session
  return { kind: "pane", title: agent?.name ?? scope.paneId, detail: place, role: agent?.role ?? null }
}
