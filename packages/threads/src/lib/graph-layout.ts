/**
 * Layout of the agent forest (XTRM-1181, design note §4.3): a layered tidy tree, no library.
 * Desktop: one column per depth, left to right; each leaf takes the next row; a parent is centred on
 * its first and last child; trees stack with a gap. Phone: the same forest as an outline (depth-first
 * order with a depth), drawn as indented cards.
 */
import type { AgentGraph } from "@/lib/agent-graph"

export const NODE_W = 232
export const NODE_H = 64
export const GHOST_H = 44
export const COLUMN = 300
export const ROW_GAP = 12
export const TREE_GAP = 16

export interface Placed {
  id: string
  x: number
  y: number
  depth: number
  height: number
}

export interface ForestLayout {
  placed: Map<string, Placed>
  width: number
  height: number
}

export function layoutForest(graph: AgentGraph, roots: readonly string[]): ForestLayout {
  const placed = new Map<string, Placed>()
  let next = 0
  let deepest = 0
  const heightOf = (id: string) => (graph.nodes.get(id)?.kind === "ghost" ? GHOST_H : NODE_H)
  const place = (id: string, depth: number, seen: Set<string>) => {
    // The builder cuts cycles; the guard keeps a malformed graph from recursing forever.
    if (seen.has(id)) return
    seen.add(id)
    deepest = Math.max(deepest, depth)
    const height = heightOf(id)
    const kids = (graph.children.get(id) ?? []).filter((child) => !seen.has(child))
    if (!kids.length) {
      placed.set(id, { id, x: depth * COLUMN, y: next, depth, height })
      next += NODE_H + ROW_GAP
      return
    }
    for (const child of kids) place(child, depth + 1, seen)
    const ys = kids.map((child) => placed.get(child)).filter((p): p is Placed => !!p).map((p) => p.y)
    const centre = (ys[0]! + ys[ys.length - 1]!) / 2
    placed.set(id, { id, x: depth * COLUMN, y: centre + (NODE_H - height) / 2, depth, height })
  }
  const seen = new Set<string>()
  roots.forEach((root, index) => {
    if (index > 0) next += TREE_GAP
    place(root, 0, seen)
  })
  const height = roots.length ? next - ROW_GAP : 0
  return { placed, width: roots.length ? deepest * COLUMN + NODE_W : 0, height }
}

export interface OutlineRow {
  id: string
  depth: number
}

export function outlineOrder(graph: AgentGraph, roots: readonly string[]): OutlineRow[] {
  const rows: OutlineRow[] = []
  const seen = new Set<string>()
  const walk = (id: string, depth: number) => {
    if (seen.has(id)) return
    seen.add(id)
    rows.push({ id, depth })
    for (const child of graph.children.get(id) ?? []) walk(child, depth + 1)
  }
  for (const root of roots) walk(root, 0)
  return rows
}

/** A cubic from the parent's right edge to the child's left edge, both at mid-height. */
export function edgePath(from: Placed, to: Placed): string {
  const x1 = from.x + NODE_W
  const y1 = from.y + from.height / 2
  const x2 = to.x
  const y2 = to.y + to.height / 2
  const mid = (x1 + x2) / 2
  return `M${x1} ${y1} C${mid} ${y1} ${mid} ${y2} ${x2} ${y2}`
}
