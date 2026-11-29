import { activationStatus, type SpecialistActivation } from "../shared/specialists.ts"
import type { AgentStatus, ViewerAgent, ViewerSession } from "../shared/types.ts"

/**
 * The sidebar's data model: tmux session > window > pane, built from the agents that
 * discovery already returns. A pane is listed only when it holds a pi or claude agent, so
 * empty panes, and windows or sessions left with no agent, never appear.
 */

export type SidebarState = "idle" | "running" | "error"

/**
 * The states a pane row can show, and nothing else. The server's `waiting` means a finished
 * turn that awaits input, which is idle. "Needs attention" is not a state today: the server
 * proves no condition for it (no permission prompt, no question), so the set is idle, running
 * and error, and `unknown` reads as idle.
 */
export function stateOf(status: AgentStatus): SidebarState {
  // `attention` is a running turn that waits for the operator; `quiet` reads as idle, as the
  // same agent did before the quiet status existed. The sidebar gains no new dot here.
  if (status === "working" || status === "attention") return "running"
  if (status === "error") return "error"
  return "idle"
}

export const STATE_LABEL: Record<SidebarState, string> = {
  idle: "idle",
  running: "running",
  error: "error",
}

export interface PaneNode {
  kind: "pane"
  key: string
  session: string
  agent: ViewerAgent
}

export interface WindowNode {
  kind: "window"
  key: string
  session: string
  /** Stable tmux window id (@N). */
  windowId: string
  /** Current tmux index, for display and ordering. */
  index: number
  name: string
  panes: PaneNode[]
}

export interface SessionNode {
  kind: "session"
  key: string
  name: string
  windows: WindowNode[]
  /** Agents in the session, the count the row shows. */
  count: number
}

/**
 * A specialist activation, nested under the pane that dispatched it (XTRM-1062, docs/design/
 * specialists.md §5). It is a row, not a scope: no URL carries it and no menu acts on it.
 */
export interface SpecialistNode {
  kind: "specialist"
  key: string
  session: string
  /** The dispatcher pane's row: the nest's parent, and where the elbow points. */
  pane: PaneNode
  activation: SpecialistActivation
}

export type TreeNode = SessionNode | WindowNode | PaneNode | SpecialistNode

export const paneKey = (paneId: string) => `p:${paneId}`

export const specialistKey = (paneId: string, activationId: string) => `a:${paneId}:${activationId}`

const warnedDuplicates = new Set<string>()

/** A repeated pane id is a discovery fault, not a normal state: say so once per pair, never silently. */
function warnDuplicatePane(session: string, paneId: string, keptId: string, droppedId: string) {
  const id = `${session}|${paneId}|${keptId}|${droppedId}`
  if (warnedDuplicates.has(id)) return
  warnedDuplicates.add(id)
  console.warn(`pi-viewer: pane ${paneId} in session ${session} has two agents; kept ${keptId}, dropped ${droppedId}`)
}

export function buildTree(sessions: ViewerSession[]): SessionNode[] {
  const tree: SessionNode[] = []
  for (const session of sessions) {
    const byWindow = new Map<string, ViewerAgent[]>()
    // A pane id keys its row (`p:%N`) and the URL. Two agents on one pane id would repeat the key, so
    // the first agent wins (XTRM-1044: React "two children with the same key" seen once in a live run).
    const seenPanes = new Map<string, ViewerAgent>()
    for (const agent of session.agents) {
      if (!agent.paneId) continue
      const kept = seenPanes.get(agent.paneId)
      if (kept) {
        warnDuplicatePane(session.name, agent.paneId, kept.id, agent.id)
        continue
      }
      seenPanes.set(agent.paneId, agent)
      const key = agent.windowId || String(agent.windowIndex)
      const list = byWindow.get(key) ?? []
      list.push(agent)
      byWindow.set(key, list)
    }
    const windows: WindowNode[] = [...byWindow.entries()]
      .map(([windowId, agents]) => {
        const index = agents[0]?.windowIndex ?? 0
        const ordered = [...agents].sort((a, b) => a.paneIndex - b.paneIndex || a.paneId.localeCompare(b.paneId))
        return {
          kind: "window" as const,
          key: `w:${session.name}:${windowId}`,
          session: session.name,
          windowId,
          index,
          name: ordered[0]?.windowName || `window ${windowId}`,
          panes: ordered.map((agent) => ({
            kind: "pane" as const,
            key: paneKey(agent.paneId),
            session: session.name,
            agent,
          })),
        }
      })
      .sort((a, b) => a.index - b.index || a.windowId.localeCompare(b.windowId))
    const count = windows.reduce((sum, window) => sum + window.panes.length, 0)
    if (!count) continue
    tree.push({ kind: "session", key: `s:${session.name}`, name: session.name, windows, count })
  }
  return tree
}

/**
 * The session being read refreshes with the thread poll; the others keep the discovery poll.
 * A thread payload that belongs to another session (a stale one, right after a cross-session
 * select) is ignored, so no session shows another session's agents and no pane key repeats.
 */
function sameAgent(a: ViewerAgent, b: ViewerAgent): boolean {
  const keys = Object.keys(a) as (keyof ViewerAgent)[]
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key])
}

/** Keep agent object identity while its fields are unchanged: a poll that only re-lists the same
 *  agents must not invalidate every memoized turn row. */
export function mergeAgents(previous: ViewerAgent[], fresh: ViewerAgent[]): ViewerAgent[] {
  const byId = new Map(previous.map((agent) => [agent.id, agent]))
  let changed = previous.length !== fresh.length
  const merged = fresh.map((agent) => {
    const prior = byId.get(agent.id)
    if (prior && sameAgent(prior, agent)) return prior
    changed = true
    return agent
  })
  return changed ? merged : previous
}

export function mergeLive(
  sessions: ViewerSession[],
  current: string | null,
  fresh: { session: string; agents: ViewerAgent[] } | null,
): ViewerSession[] {
  if (!fresh || !current || fresh.session !== current) return sessions
  const entry = sessions.find((candidate) => candidate.name === current)
  if (!entry) return sessions
  const agents = mergeAgents(entry.agents, fresh.agents)
  if (agents === entry.agents) return sessions
  return sessions.map((candidate) => (candidate.name === current ? { ...candidate, agents } : candidate))
}

export interface FlatRow {
  key: string
  /** aria-level: session 1, window 2, pane 3, specialist 4 (a child of a single-pane window's
   *  promoted pane sits at 3, because its pane is the row above it at 2). */
  level: 1 | 2 | 3 | 4
  node: TreeNode
  parentKey: string | null
  expandable: boolean
  expanded: boolean
  /** Position among its siblings, for aria-posinset and aria-setsize. */
  index: number
  siblings: number
}

const NO_KEYS: ReadonlySet<string> = new Set()

/**
 * Whether a dispatcher is disclosed without an explicit choice (§5.1): it is open while any child
 * is live — working, needs you, or quiet — and folded once every child is settled or gone.
 */
/**
 * A nest opens by default while a child is live, blocked or failed (note §5.1). The test reads the native
 * phase, not the derived dot: a settled child ages to `quiet` after the viewer's 15 minutes, and a nest must
 * never open itself because of that.
 */
export function nestOpen(specialists: readonly SpecialistActivation[], now: number = Date.now()): boolean {
  return specialists.some((activation) => {
    if (activation.askedAt) return true
    const { status } = activationStatus(activation, now)
    const live = activation.phase === "starting" || activation.phase === "running" || activation.phase === "stopping"
    return live || status === "attention" || status === "error"
  })
}

/**
 * The rows that are visible: children of a collapsed group are left out.
 *
 * `open` holds the dispatchers the operator opened by hand; `collapsed` holds everything folded by
 * hand, so a nest the operator folded stays folded even while a child runs, and a nest the operator
 * opened stays open after its last child settles.
 */
export function flatten(tree: SessionNode[], collapsed: ReadonlySet<string>, open: ReadonlySet<string> = NO_KEYS): FlatRow[] {
  const rows: FlatRow[] = []
  tree.forEach((session, sessionIndex) => {
    const sessionOpen = !collapsed.has(session.key)
    rows.push({
      key: session.key,
      level: 1,
      node: session,
      parentKey: null,
      expandable: true,
      expanded: sessionOpen,
      index: sessionIndex,
      siblings: tree.length,
    })
    if (!sessionOpen) return
    // A window with one pane adds nothing the pane row does not say: the row is left out and its
    // pane sits one level up, directly under the session. Its window stays a selectable scope in
    // the URL and the header; the window name is in the pane row's tooltip.
    session.windows.forEach((window, windowIndex) => {
      if (window.panes.length === 1) {
        const pane = window.panes[0]
        const children = pane.agent.specialists ?? []
        const paneOpen = nestDisclosed(pane.key, children, collapsed, open)
        rows.push({
          key: pane.key,
          level: 2,
          node: pane,
          parentKey: session.key,
          expandable: children.length > 0,
          expanded: paneOpen,
          index: windowIndex,
          siblings: session.windows.length,
        })
        if (paneOpen) pushSpecialists(rows, pane, children, 3)
        return
      }
      const windowOpen = !collapsed.has(window.key)
      rows.push({
        key: window.key,
        level: 2,
        node: window,
        parentKey: session.key,
        expandable: true,
        expanded: windowOpen,
        index: windowIndex,
        siblings: session.windows.length,
      })
      if (!windowOpen) return
      window.panes.forEach((pane, paneIndex) => {
        const children = pane.agent.specialists ?? []
        const paneOpen = nestDisclosed(pane.key, children, collapsed, open)
        rows.push({
          key: pane.key,
          level: 3,
          node: pane,
          parentKey: window.key,
          expandable: children.length > 0,
          expanded: paneOpen,
          index: paneIndex,
          siblings: window.panes.length,
        })
        if (paneOpen) pushSpecialists(rows, pane, children, 4)
      })
    })
  })
  return rows
}

function nestDisclosed(pane: string, children: readonly SpecialistActivation[], collapsed: ReadonlySet<string>, open: ReadonlySet<string>): boolean {
  if (!children.length) return false
  if (collapsed.has(pane)) return false
  if (open.has(pane)) return true
  return nestOpen(children)
}

/** A dispatcher's children, one level below its own row, in the order the server sent (R2, §5.3). */
function pushSpecialists(rows: FlatRow[], pane: PaneNode, children: readonly SpecialistActivation[], level: 3 | 4): void {
  children.forEach((activation, index) => {
    rows.push({
      key: specialistKey(pane.agent.paneId, activation.id),
      level,
      node: { kind: "specialist", key: specialistKey(pane.agent.paneId, activation.id), session: pane.session, pane, activation },
      parentKey: pane.key,
      expandable: false,
      expanded: false,
      index,
      siblings: children.length,
    })
  })
}

export type TreeAction =
  | { type: "focus"; key: string }
  | { type: "toggle"; key: string; open: boolean }
  | { type: "activate"; key: string }

/** Keyboard model of the tree (WAI-ARIA tree pattern). Returns null for a key it does not own. */
export function navigate(rows: FlatRow[], currentKey: string, key: string): TreeAction | null {
  const at = rows.findIndex((row) => row.key === currentKey)
  if (at === -1) return null
  const row = rows[at]
  switch (key) {
    case "ArrowDown":
      return at + 1 < rows.length ? { type: "focus", key: rows[at + 1].key } : { type: "focus", key: row.key }
    case "ArrowUp":
      return at > 0 ? { type: "focus", key: rows[at - 1].key } : { type: "focus", key: row.key }
    case "Home":
      return { type: "focus", key: rows[0].key }
    case "End":
      return { type: "focus", key: rows[rows.length - 1].key }
    case "ArrowRight":
      if (row.expandable && !row.expanded) return { type: "toggle", key: row.key, open: true }
      if (row.expandable && rows[at + 1]?.parentKey === row.key) return { type: "focus", key: rows[at + 1].key }
      return null
    case "ArrowLeft":
      if (row.expandable && row.expanded) return { type: "toggle", key: row.key, open: false }
      return row.parentKey ? { type: "focus", key: row.parentKey } : null
    case "Enter":
    case " ":
      // Every level is a selectable scope; the arrows expand and collapse.
      return { type: "activate", key: row.key }
    default:
      return null
  }
}

/**
 * Where focus goes when the focused row is no longer visible: its nearest visible ancestor,
 * found through the parents remembered from earlier renders. Null when none is left.
 */
export function survivingFocus(
  parents: ReadonlyMap<string, string | null>,
  rows: readonly FlatRow[],
  key: string,
): string | null {
  const visible = new Set(rows.map((row) => row.key))
  let cursor: string | null | undefined = key
  const seen = new Set<string>()
  while (cursor && !seen.has(cursor)) {
    if (visible.has(cursor)) return cursor
    seen.add(cursor)
    cursor = parents.get(cursor)
  }
  return null
}

/** One-axis roving focus for the rail toolbar. Returns the next index, or null for a key it does not own. */
export function railNext(count: number, index: number, key: string): number | null {
  if (count <= 0) return null
  if (key === "ArrowDown") return Math.min(index + 1, count - 1)
  if (key === "ArrowUp") return Math.max(index - 1, 0)
  if (key === "Home") return 0
  if (key === "End") return count - 1
  return null
}
