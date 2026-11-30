import { strict as assert } from "node:assert"
import { test } from "node:test"

import { buildTree, flatten, paneKey, type FlatRow } from "../src/lib/tree.ts"
import type { SpecialistActivation } from "../src/shared/specialists.ts"
import type { ViewerAgent, ViewerSession } from "../src/shared/types.ts"

let counter = 0

function agent(extra: Partial<ViewerAgent> & { paneId: string }): ViewerAgent {
  counter += 1
  return {
    id: extra.paneId,
    panePid: 100 + counter,
    provider: "pi",
    piPid: 200 + counter,
    tmuxSession: "xx",
    windowIndex: 0,
    windowId: `@${(extra.windowIndex ?? 0) + 1}`,
    windowName: "w0",
    paneIndex: 0,
    name: `agent-${extra.paneId}`,
    role: null,
    title: "",
    cwd: "/work",
    sessionFile: null,
    sessionId: null,
    sessionName: null,
    model: null,
    thinkingLevel: null,
    modifiedAt: 0,
    lastWriteAt: 0,
    eventCount: 0,
    status: "idle",
    statusNote: null,
    ...extra,
  }
}

function activation(id: string, phase: SpecialistActivation["phase"], extra: Partial<SpecialistActivation> = {}): SpecialistActivation {
  return {
    id,
    specialist: "executor",
    work: "CORE-2834",
    phase,
    dispatchedAt: 1_000,
    lastActivityAt: 2_000,
    askedAt: null,
    askKind: null,
    sessionFile: null,
    sessionId: null,
    worktree: null,
    model: null,
    thinkingLevel: null,
    turns: 1,
    tokens: null,
    resultStatus: null,
    note: null,
    ...extra,
  }
}

function session(agents: ViewerAgent[]): ViewerSession {
  return { name: "xx", serverId: "tmux:test", agents, capturedAt: 0 }
}

function rowsOf(agents: ViewerAgent[], collapsed: string[] = [], open: string[] = []): FlatRow[] {
  return flatten(buildTree([session(agents)]), new Set(collapsed), new Set(open))
}

test("a live activation nests one level below its dispatcher's pane row, folded by default", () => {
  const nested = agent({
    paneId: "%31",
    windowIndex: 0,
    specialists: [activation("act:1", "running", { specialist: "executor" })],
  })
  const neighbour = agent({ paneId: "%32", windowIndex: 0, paneIndex: 1 })
  const folded = rowsOf([nested, neighbour])
  const closedPane = folded.find((row) => row.key === paneKey("%31"))!
  assert.equal(closedPane.level, 3, "a pane in a multi-pane session owns a window row above it")
  assert.equal(closedPane.expandable, true)
  assert.equal(closedPane.expanded, false, "every nest starts folded (operator ruling, 2026-11-29)")
  assert.equal(folded.some((row) => row.node.kind === "specialist"), false)

  const rows = rowsOf([nested, neighbour], [], [paneKey("%31")])
  const pane = rows.find((row) => row.key === paneKey("%31"))!
  assert.equal(pane.expanded, true, "the operator's open wins")
  const child = rows[rows.indexOf(pane) + 1]
  assert.equal(child.node.kind, "specialist")
  assert.equal(child.level, 4)
  assert.equal(child.parentKey, pane.key)
  assert.equal(child.index, 0)
  assert.equal(child.siblings, 1)
})

test("a settled activation keeps no row, opened or not", () => {
  const dispatcher = agent({ paneId: "%31", specialists: [activation("act:1", "settled"), activation("act:2", "stopped")] })
  const closed = rowsOf([dispatcher])
  const opened = rowsOf([dispatcher], [], [paneKey("%31")])
  const pane = opened.find((row) => row.key === paneKey("%31"))!
  assert.equal(closed.some((row) => row.node.kind === "specialist"), false)
  assert.equal(opened.some((row) => row.node.kind === "specialist"), false)
  assert.equal(pane.expandable, false, "nothing left to unfold, so no chevron")
})

test("an explicit close hides a live nest, and the count still holds every activation", () => {
  const dispatcher = agent({
    paneId: "%31",
    specialists: [activation("act:1", "running"), activation("act:2", "settled"), activation("act:3", "running", { askedAt: 1, phase: "needs_reply" })],
  })
  const rows = rowsOf([dispatcher], [paneKey("%31")])
  const pane = rows.find((row) => row.key === paneKey("%31"))!
  assert.equal(pane.expanded, false)
  assert.equal(rows.some((row) => row.node.kind === "specialist"), false)
  assert.equal(dispatcher.specialists!.length, 3)
})

test("children order as the plugin orders them and carry the row key the selection uses", () => {
  const dispatcher = agent({
    paneId: "%31",
    specialists: [activation("act:s", "settled"), activation("act:l", "running"), activation("act:b", "needs_reply", { askedAt: 5 })],
  })
  // The server orders before it hands the rows over; the tree keeps that order.
  dispatcher.specialists = [activation("act:b", "needs_reply", { askedAt: 5 }), activation("act:l", "running"), activation("act:s", "settled")]
  const rows = rowsOf([dispatcher], [], [paneKey("%31")])
  const children = rows.filter((row) => row.node.kind === "specialist")
  assert.deepEqual(
    children.map((row) => row.key),
    ["a:%31:act:b", "a:%31:act:l"],
  )
  assert.deepEqual(children.map((row) => row.index), [0, 1])
  assert.deepEqual(children.map((row) => row.siblings), [2, 2])
})

test("a single-pane window's promoted pane nests its children one level below itself", () => {
  const dispatcher = agent({ paneId: "%31", specialists: [activation("act:1", "running")] })
  const other = agent({ paneId: "%9", tmuxSession: "yy" })
  const tree = buildTree([session([dispatcher]), { name: "yy", serverId: "tmux:test", agents: [other], capturedAt: 0 }])
  const rows = flatten(tree, new Set(), new Set([paneKey("%31")]))
  const pane = rows.find((row) => row.key === paneKey("%31"))!
  assert.equal(pane.level, 2)
  const child = rows[rows.indexOf(pane) + 1]
  assert.equal(child.node.kind, "specialist")
  assert.equal(child.level, 3)
  // The child of a level-2 pane still starts one indent step right of the pane's text (note §5.2).
  assert.equal((child.level - 1) * 8, 16)
})
