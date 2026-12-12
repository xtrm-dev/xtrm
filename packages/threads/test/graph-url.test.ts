// The agent graph's URL flag (XTRM-1181, design note §4.1; PR #538 review item 2).
import { strict as assert } from "node:assert"
import { test } from "node:test"

import { chainRunOf, chainStepOf, graphSearch, hasChains, hasGraph, nextSearch, urlWrite } from "../src/lib/graph-url.ts"

test("opening with a scope adds view=graph to the scope's search", () => {
  assert.equal(nextSearch("?s=xx&w=%401&p=%250", true, "?s=xx&w=%401&p=%250"), "?s=xx&w=%401&p=%250&view=graph")
})

test("closing with a scope drops view=graph", () => {
  assert.equal(nextSearch("?s=xx", false, "?s=xx&view=graph"), "?s=xx")
})

test("closing with no scope clears view=graph from the current search (the review's case)", () => {
  assert.equal(nextSearch(null, false, "?view=graph"), "")
  assert.equal(nextSearch(null, false, "?s=gone&view=graph"), "?s=gone")
})

test("opening with no scope keeps the current search and adds the flag", () => {
  assert.equal(nextSearch(null, true, ""), "?view=graph")
  assert.equal(nextSearch(null, true, "?s=pending"), "?s=pending&view=graph")
})

test("no scope and no graph leaves a search without the flag unchanged", () => {
  assert.equal(nextSearch(null, false, "?s=xx&p=%251"), "?s=xx&p=%251")
})

test("urlWrite: a close with no scope writes the bare path (the guard the review asked for)", () => {
  // Re-adding an early return for "no scope and no graph" makes this null, and this test fails.
  assert.equal(urlWrite(null, false, "?view=graph", "/"), "/")
  assert.equal(urlWrite(null, false, "?s=gone&view=graph", "/"), "?s=gone")
})

test("urlWrite: open, close with a scope, and no change", () => {
  assert.equal(urlWrite(null, true, "", "/"), "?view=graph")
  assert.equal(urlWrite({ kind: "session", session: "xx" }, false, "?s=xx&view=graph", "/"), "?s=xx")
  assert.equal(urlWrite({ kind: "session", session: "xx" }, true, "?s=xx&view=graph", "/"), null)
  assert.equal(urlWrite({ kind: "pane", session: "xx", window: 1, paneId: "%3" }, true, "?s=xx", "/"), "?s=xx&w=1&p=%253&view=graph")
  assert.equal(urlWrite(null, false, "?s=xx", "/"), null)
  assert.equal(urlWrite(null, false, "", "/"), null)
})

test("hasGraph reads only view=graph", () => {
  assert.equal(hasGraph("?view=graph"), true)
  assert.equal(hasGraph("?s=xx&view=graph"), true)
  assert.equal(hasGraph("?view=all"), false)
  assert.equal(hasGraph(""), false)
  assert.equal(graphSearch("?view=graph", true), "?view=graph")
})

// The chains view rides on the same flag with its own run and step (XTRM-1289).
test("chains: the run and the step follow the flag, and both are dropped when the view closes", () => {
  assert.equal(nextSearch(null, "chains", ""), "?view=chains")
  assert.equal(nextSearch(null, "chains", "", "run-1"), "?view=chains&chain=run-1")
  assert.equal(nextSearch(null, "chains", "?view=chains&chain=run-1", "run-1", "explorer"), "?view=chains&chain=run-1&step=explorer")
  assert.equal(nextSearch(null, "chains", "?view=chains&chain=run-1&step=explorer", "run-1"), "?view=chains&chain=run-1")
  assert.equal(nextSearch(null, null, "?view=chains&chain=run-1&step=explorer"), "")
  // A step without a run is not an address the view can use.
  assert.equal(nextSearch(null, "chains", "", null, "explorer"), "?view=chains")
})

test("chains: the address is read back as the run and step the view opens on", () => {
  assert.equal(hasChains("?view=chains&chain=run-1&step=explorer"), true)
  assert.equal(hasChains("?view=graph"), false)
  assert.equal(chainRunOf("?view=chains&chain=run-1&step=explorer"), "run-1")
  assert.equal(chainRunOf("?view=chains"), null)
  assert.equal(chainStepOf("?view=chains&chain=run-1&step=explorer"), "explorer")
  assert.equal(chainStepOf("?view=chains&chain=run-1"), null)
  // Opening the graph drops a chain address rather than carrying a dead step into it.
  assert.equal(urlWrite(null, "graph", "?view=chains&chain=run-1&step=explorer", "/"), "?view=graph")
})
