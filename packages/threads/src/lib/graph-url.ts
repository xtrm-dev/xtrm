/**
 * The full-page views ride on the URL as `view=graph` (XTRM-1181, design note §4.1) and `view=chains`
 * (XTRM-1289), so reload and Back keep them. Pure, so every open and close path is unit-tested
 * (PR #538 review: a close with no scope left the flag).
 *
 * The chains view carries the run it has open as `chain=<chain-run-id>` and the step it drilled into
 * as `step=<step-id>`; both are dropped when the view is not `chains`, so a stale id never survives
 * a close.
 */

import { serialiseScope, type Scope } from "./scope.ts"

/**
 * Which full-page view the address names, if any. `boolean` is still accepted because the graph's
 * own open/close decisions are booleans: `true` is `graph`, `false` is no view.
 */
export type UrlView = "graph" | "chains" | null | boolean

function viewOf(search: string): UrlView {
  const view = new URLSearchParams(search).get("view")
  return view === "graph" || view === "chains" ? view : null
}

/** `search` with `view` set or removed and the chain ids following it; "" when nothing is left. */
export function viewSearch(search: string, requested: UrlView, chain: string | null = null, step: string | null = null): string {
  const view = requested === true ? "graph" : requested === false ? null : requested
  const params = new URLSearchParams(search)
  if (view) params.set("view", view)
  else params.delete("view")
  if (view === "chains" && chain) params.set("chain", chain)
  else params.delete("chain")
  if (view === "chains" && chain && step) params.set("step", step)
  else params.delete("step")
  const text = params.toString()
  return text ? `?${text}` : ""
}

/** The graph's own flag, kept for the call sites that only know the graph. */
export function graphSearch(search: string, graph: boolean): string {
  return viewSearch(search, graph ? "graph" : null)
}

export function hasGraph(search: string): boolean {
  return viewOf(search) === "graph"
}

export function hasChains(search: string): boolean {
  return viewOf(search) === "chains"
}

/** The chain run the chains view has open, or null. */
export function chainRunOf(search: string): string | null {
  const run = new URLSearchParams(search).get("chain")
  return run ? run : null
}

/** The step the chains view has drilled into, or null. */
export function chainStepOf(search: string): string | null {
  const step = new URLSearchParams(search).get("step")
  return step ? step : null
}

/**
 * The URL write App makes after a scope or graph change: the new address (search, or the bare path when the
 * search is empty), or null when the URL already matches. It takes the scope itself, so App passes its state
 * as it is and has no branch on the scope (PR #538 reviews): a no-scope close turns `?view=graph` into the path.
 */
export function urlWrite(scope: Scope | null, view: UrlView, current: string, path: string, chain: string | null = null, step: string | null = null): string | null {
  const search = nextSearch(scope && serialiseScope(scope), view, current, chain, step)
  if (search === current) return null
  return search || path
}

/**
 * The search the app writes: the scope's own search when a scope is resolved, else the current one, with
 * the graph flag following `graph` in both cases. A caller writes it only when it differs from `current`.
 */
export function nextSearch(scopeSearch: string | null, view: UrlView, current: string, chain: string | null = null, step: string | null = null): string {
  return viewSearch(scopeSearch ?? current, view, chain, step)
}
