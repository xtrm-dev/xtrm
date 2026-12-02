/**
 * The agent graph (XTRM-1181): who dispatched whom, from the pane options discovery already reads.
 * Design: docs/design/xtrm-1181-agent-graph.md §2.2, with the lead's rulings of 2026-11-29.
 *
 * Pure: agents and the non-agent parent panes in, a forest out. An edge's evidence is kept as its
 * state so the view can draw and explain it:
 *   agree   @agent_parent_pane is a live agent pane and @agent_dispatcher equals its @agent_holder
 *   pane    @agent_parent_pane is a live agent pane; the dispatcher is empty or names someone else
 *   shell   @agent_parent_pane is a live pane that runs no agent (the operator's shell)
 *   name    no live parent pane; exactly one other live agent holds the dispatcher name (inferred)
 *   gone    @agent_parent_pane is set but no live pane has that id, and no single name match
 * Ruling 3 governs the name alone: several or no name matches draw no name edge. An agent with no parent
 * pane is then "Not dispatched by an agent"; an agent whose parent pane is set but gone keeps its gone edge
 * (the pane option is evidence), and its ghost records, for every distinct dispatcher name its children carry,
 * how many live panes hold it, so the
 * ghost never claims the name is absent when several panes hold it (PR #538 review).
 * A parent chain that loops (possible after pane-id reuse) is cut at the member with the lowest pane id.
 */
import type { ParentPane, ViewerAgent } from "@/shared/types"
import { paneOnServer } from "../shared/agent-key.ts"

export type EdgeState = "agree" | "pane" | "shell" | "name" | "gone"

export interface GhostNode {
  kind: "ghost"
  id: string
  /** The pane id the children name as their parent. */
  paneId: string
  reason: "gone" | "shell"
  /** The live non-agent pane, for reason "shell". */
  shell: ParentPane | null
  /**
   * Every distinct dispatcher name the ghost's children carry, in child order, with how many live agents
   * hold it (PR #538 re-review: a shared ghost reads all its children, not the first). For reason "gone" a
   * count is 0 or 2 and more: exactly one holder draws a name edge instead of a ghost edge.
   */
  dispatchers: GhostDispatcher[]
}

export interface GhostDispatcher {
  name: string
  holders: number
}

export interface AgentNode {
  kind: "agent"
  id: string
  agent: ViewerAgent
}

export type GraphNode = AgentNode | GhostNode

export interface GraphEdge {
  /** Parent node id: a pane id, or a ghost id. */
  from: string
  /** Child pane id. */
  to: string
  state: EdgeState
  /** For a pane edge: the dispatcher the child names, when it differs from the parent's holder. */
  differs: string | null
}

export interface AgentGraph {
  nodes: Map<string, GraphNode>
  edges: GraphEdge[]
  /** Child node ids per parent node id, in sidebar order. */
  children: Map<string, string[]>
  /** Roots that have children (ghosts always do), in sidebar order. */
  roots: string[]
  /** Agents with neither parent nor child, in sidebar order. */
  unlinked: string[]
  /** Agents whose parent edge was dropped to break a cycle: child pane id -> the parent it named. */
  cycles: Map<string, string>
}

export const ghostId = (paneId: string) => `ghost:${paneId}`

/** "%12" -> 12; a malformed id sorts last. */
function paneNumber(id: string): number {
  const n = Number(id.replace(/^%/, ""))
  return Number.isFinite(n) ? n : Number.MAX_SAFE_INTEGER
}

function sidebarOrder(a: ViewerAgent, b: ViewerAgent): number {
  return (
    a.tmuxSession.localeCompare(b.tmuxSession) ||
    a.windowIndex - b.windowIndex ||
    a.paneIndex - b.paneIndex ||
    paneNumber(a.paneId) - paneNumber(b.paneId)
  )
}

export function buildAgentGraph(
  agents: readonly ViewerAgent[],
  parentPanes: Readonly<Record<string, ParentPane>> = {},
): AgentGraph {
  const ordered = [...agents].sort(sidebarOrder)
  const entries = ordered.map((agent) => ({ agent, id: paneOnServer(agent, agent.paneId) }))
  const byPane = new Map(entries.map(({ id, agent }) => [id, agent]))
  const holders = new Map<string, string[]>()
  const holderKey = (agent: ViewerAgent, holder: string) => paneOnServer(agent, holder)
  for (const { id, agent } of entries) {
    if (!agent.holder) continue
    const key = holderKey(agent, agent.holder)
    holders.set(key, [...(holders.get(key) ?? []), id])
  }

  const nodes = new Map<string, GraphNode>(entries.map(({ agent, id }) => [id, { kind: "agent", id, agent }]))
  /** Child pane id -> its edge, before cycles are cut. */
  const parentEdge = new Map<string, GraphEdge>()

  for (const { id, agent } of entries) {
    const pane = agent.parentPane ?? null
    const parentKey = pane ? paneOnServer(agent, pane) : null
    const dispatcher = agent.dispatcher ?? null
    const parent = parentKey ? byPane.get(parentKey) : undefined
    if (parentKey && parent) {
      const agree = !!dispatcher && dispatcher === parent.holder
      parentEdge.set(id, {
        from: parentKey,
        to: id,
        state: agree ? "agree" : "pane",
        differs: dispatcher && !agree ? dispatcher : null,
      })
      continue
    }
    const named = dispatcher ? (holders.get(holderKey(agent, dispatcher)) ?? []).filter((holder) => holder !== id) : []
    const shell = parentKey ? parentPanes[parentKey] : undefined
    if (pane && parentKey && shell) {
      const ghost = ghostId(parentKey)
      if (!nodes.has(ghost)) nodes.set(ghost, { kind: "ghost", id: ghost, paneId: pane, reason: "shell", shell, dispatchers: [] })
      addDispatcher(nodes.get(ghost) as GhostNode, dispatcher, named.length)
      parentEdge.set(id, { from: ghost, to: id, state: "shell", differs: null })
      continue
    }
    if (named.length === 1) {
      parentEdge.set(id, { from: named[0]!, to: id, state: "name", differs: null })
      continue
    }
    if (pane && parentKey) {
      const ghost = ghostId(parentKey)
      if (!nodes.has(ghost)) nodes.set(ghost, { kind: "ghost", id: ghost, paneId: pane, reason: "gone", shell: null, dispatchers: [] })
      addDispatcher(nodes.get(ghost) as GhostNode, dispatcher, named.length)
      parentEdge.set(id, { from: ghost, to: id, state: "gone", differs: null })
    }
  }

  const cycles = cutCycles(parentEdge, (id) => paneNumber(byPane.get(id)?.paneId ?? id))

  const children = new Map<string, string[]>()
  const edges: GraphEdge[] = []
  for (const { id } of entries) {
    const edge = parentEdge.get(id)
    if (!edge) continue
    edges.push(edge)
    children.set(edge.from, [...(children.get(edge.from) ?? []), id])
  }

  const ghosts = [...nodes.values()]
    .filter((node): node is GhostNode => node.kind === "ghost")
    .sort((a, b) => paneNumber(a.paneId) - paneNumber(b.paneId))
  // Roots interleave in sidebar order; ghosts (whose position in tmux is unknown or not an agent) follow.
  const agentRoots = entries.filter(({ id }) => !parentEdge.has(id)).map(({ id }) => id)
  const roots = [...agentRoots.filter((id) => children.has(id)), ...ghosts.map((ghost) => ghost.id)]
  const unlinked = agentRoots.filter((id) => !children.has(id))
  return { nodes, edges, children, roots, unlinked, cycles }
}

/** Records a child's dispatcher name on its ghost once per distinct name. */
function addDispatcher(ghost: GhostNode, name: string | null, holders: number): void {
  if (!name || ghost.dispatchers.some((entry) => entry.name === name)) return
  ghost.dispatchers.push({ name, holders })
}

/** Drops one edge per loop among agent-to-agent edges; returns child -> the parent it named. */
function cutCycles(parentEdge: Map<string, GraphEdge>, order: (id: string) => number): Map<string, string> {
  const cut = new Map<string, string>()
  const settled = new Set<string>()
  for (const start of [...parentEdge.keys()].sort((a, b) => order(a) - order(b))) {
    const path: string[] = []
    const onPath = new Set<string>()
    let at: string | undefined = start
    while (at && !settled.has(at) && !onPath.has(at)) {
      path.push(at)
      onPath.add(at)
      at = parentEdge.get(at)?.from
    }
    if (at && onPath.has(at)) {
      const loop = path.slice(path.indexOf(at))
      const victim = loop.reduce((low, id) => (order(id) < order(low) ? id : low))
      cut.set(victim, parentEdge.get(victim)!.from)
      parentEdge.delete(victim)
    }
    for (const id of path) settled.add(id)
  }
  return cut
}

/** The tmux sessions a tree touches, for the session filter: a lineage is kept whole across sessions. */
export function treeSessions(graph: AgentGraph, root: string): Set<string> {
  const found = new Set<string>()
  const walk = (id: string) => {
    const node = graph.nodes.get(id)
    if (node?.kind === "agent") found.add(node.agent.tmuxSession)
    else if (node?.kind === "ghost" && node.shell) found.add(node.shell.session)
    for (const child of graph.children.get(id) ?? []) walk(child)
  }
  walk(root)
  return found
}

/**
 * What a gone ghost says about its children's dispatcher names, true in every case (PR #538 reviews): no name,
 * a name no live pane holds, or a name several live panes hold; one clause per distinct name. One holder draws
 * a name edge, so it never lands here.
 */
export function ghostNameText(node: Pick<GhostNode, "dispatchers">): string {
  if (!node.dispatchers.length) return "no dispatcher recorded"
  return node.dispatchers.map(({ name, holders }) => (holders > 1 ? `${name} held by ${holders} panes` : `${name} held by no live pane`)).join("; ")
}

/** The parent edge of a node, when it has one. */
export function edgeTo(graph: AgentGraph, id: string): GraphEdge | undefined {
  return graph.edges.find((edge) => edge.to === id)
}
