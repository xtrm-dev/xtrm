/**
 * The agent graph rides on the URL as `view=graph` (XTRM-1181, design note §4.1), so reload and Back keep it.
 * Pure, so every open and close path is unit-tested (PR #538 review: a close with no scope left the flag).
 */

import { serialiseScope, type Scope } from "./scope.ts"

/** `search` with `view=graph` set or removed; "" when nothing is left. */
export function graphSearch(search: string, graph: boolean): string {
  const params = new URLSearchParams(search)
  if (graph) params.set("view", "graph")
  else params.delete("view")
  const text = params.toString()
  return text ? `?${text}` : ""
}

export function hasGraph(search: string): boolean {
  return new URLSearchParams(search).get("view") === "graph"
}

/**
 * The URL write App makes after a scope or graph change: the new address (search, or the bare path when the
 * search is empty), or null when the URL already matches. It takes the scope itself, so App passes its state
 * as it is and has no branch on the scope (PR #538 reviews): a no-scope close turns `?view=graph` into the path.
 */
export function urlWrite(scope: Scope | null, graph: boolean, current: string, path: string): string | null {
  const search = nextSearch(scope && serialiseScope(scope), graph, current)
  if (search === current) return null
  return search || path
}

/**
 * The search the app writes: the scope's own search when a scope is resolved, else the current one, with
 * the graph flag following `graph` in both cases. A caller writes it only when it differs from `current`.
 */
export function nextSearch(scopeSearch: string | null, graph: boolean, current: string): string {
  return graphSearch(scopeSearch ?? current, graph)
}
