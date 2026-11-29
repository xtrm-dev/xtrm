/**
 * The agent graph rides on the URL as `view=graph` (XTRM-1181, design note §4.1), so reload and Back keep it.
 * Pure, so every open and close path is unit-tested (PR #538 review: a close with no scope left the flag).
 */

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
 * The search the app writes: the scope's own search when a scope is resolved, else the current one, with
 * the graph flag following `graph` in both cases. A caller writes it only when it differs from `current`.
 */
export function nextSearch(scopeSearch: string | null, graph: boolean, current: string): string {
  return graphSearch(scopeSearch ?? current, graph)
}
