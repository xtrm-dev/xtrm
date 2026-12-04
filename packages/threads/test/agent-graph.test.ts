// The agent graph builder and its layout (XTRM-1181, design note docs/design/xtrm-1181-agent-graph.md §2.2).
import { strict as assert } from "node:assert"
import { test } from "node:test"

import { buildAgentGraph, edgeTo, ghostId, ghostNameText, treeSessions } from "../src/lib/agent-graph.ts"
import { COLUMN, GHOST_H, NODE_H, ROW_GAP, TREE_GAP, edgePath, layoutForest, outlineOrder } from "../src/lib/graph-layout.ts"
import { nonAgentParents, parseTmuxPanes } from "../server/discover.ts"
import { paneOnServer } from "../src/shared/agent-key.ts"
import type { ViewerAgent } from "../src/shared/types.ts"

function agent(paneId: string, extra: Partial<ViewerAgent> = {}): ViewerAgent {
  const n = Number(paneId.slice(1))
  return {
    id: paneId,
    paneId,
    panePid: 100 + n,
    provider: "pi",
    piPid: 200 + n,
    tmuxSession: "xx",
    windowIndex: 1,
    windowId: "@1",
    windowName: "w",
    paneIndex: n,
    name: `agent-${n}`,
    role: null,
    title: "",
    cwd: "/w",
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

/** The default server as read on 2026-11-29 12:08 (design note §2): one lead, three workers, four roots. */
const LIVE: ViewerAgent[] = [
  agent("%0", { holder: "thread-lead", role: "lead", issue: "XTRM-1098", windowIndex: 1, paneIndex: 0 }),
  agent("%7", { holder: "dulu", windowIndex: 1, paneIndex: 1 }),
  agent("%5", { holder: "25nn", role: "advisor", windowIndex: 3, paneIndex: 0 }),
  agent("%11", { role: "advisor", windowIndex: 4, paneIndex: 0 }),
  agent("%9", { holder: "k9lz", windowIndex: 4, paneIndex: 1 }),
  agent("%30", { holder: "retryui", parentPane: "%0", dispatcher: "thread-lead", issue: "XTRM-1179", windowIndex: 8, paneIndex: 0 }),
  agent("%32", { holder: "graphview", parentPane: "%0", dispatcher: "thread-lead", issue: "XTRM-1181", windowIndex: 8, paneIndex: 1 }),
  agent("%31", { holder: "corefix", parentPane: "%0", dispatcher: "thread-lead", issue: "CORE-2812", windowIndex: 8, paneIndex: 2 }),
]

test("live snapshot: three agree edges under the lead, four unlinked agents", () => {
  const graph = buildAgentGraph(LIVE)
  assert.deepEqual(graph.roots, ["%0"])
  assert.deepEqual(graph.children.get("%0"), ["%30", "%32", "%31"])
  assert.deepEqual(graph.edges.map((edge) => edge.state), ["agree", "agree", "agree"])
  assert.deepEqual(graph.unlinked, ["%7", "%5", "%11", "%9"])
  assert.equal(graph.cycles.size, 0)
})

test("pane and dispatcher links stay within one host, socket and tmux generation", () => {
  const laptop = { host: "laptop", tmuxServer: "/tmux/default", tmuxEpoch: "31" }
  const otherServers = [
    { ...laptop, host: "desktop" },
    { ...laptop, tmuxServer: "/tmux/secondary" },
    { ...laptop, tmuxEpoch: "32" },
  ]
  const lead = agent("%1", { ...laptop, holder: "lead" })
  const child = agent("%2", { ...laptop, parentPane: "%1", dispatcher: "lead" })
  const others = otherServers.map((server) => agent("%2", { ...server, parentPane: "%1", dispatcher: "lead" }))
  const shellKey = paneOnServer(otherServers[0], "%1")
  const graph = buildAgentGraph([lead, child, ...others], {
    [shellKey]: { paneId: "%1", session: "shell", command: "zsh", windowName: "shell" },
  })

  assert.equal(graph.nodes.size, 8)
  assert.equal(edgeTo(graph, paneOnServer(laptop, "%2"))?.from, paneOnServer(laptop, "%1"))
  assert.equal(edgeTo(graph, paneOnServer(otherServers[0], "%2"))?.state, "shell")
  for (const server of otherServers.slice(1)) {
    const edge = edgeTo(graph, paneOnServer(server, "%2"))
    assert.equal(edge?.state, "gone")
    assert.equal(edge?.from, ghostId(paneOnServer(server, "%1")))
  }
})

test("a dispatcher that differs from the parent's holder keeps the pane edge, marked", () => {
  const graph = buildAgentGraph([agent("%1", { holder: "lead" }), agent("%2", { parentPane: "%1", dispatcher: "someone" })])
  const edge = edgeTo(graph, "%2")
  assert.equal(edge?.state, "pane")
  assert.equal(edge?.differs, "someone")
})

test("a parent pane with no dispatcher is a pane edge, not a differing one", () => {
  const graph = buildAgentGraph([agent("%1", { holder: "lead" }), agent("%2", { parentPane: "%1" })])
  assert.deepEqual(edgeTo(graph, "%2"), { from: "%1", to: "%2", state: "pane", differs: null })
})

test("dispatcher name only: an edge when exactly one other live agent holds the name", () => {
  const graph = buildAgentGraph([agent("%1", { holder: "lead" }), agent("%2", { dispatcher: "lead" })])
  assert.equal(edgeTo(graph, "%2")?.state, "name")
  assert.deepEqual(graph.roots, ["%1"])
})

test("dispatcher name held by several panes: no edge, the agent is unlinked (ruling 3)", () => {
  const graph = buildAgentGraph([agent("%1", { holder: "k9lz" }), agent("%2", { holder: "k9lz" }), agent("%3", { dispatcher: "k9lz" })])
  assert.equal(graph.edges.length, 0)
  assert.deepEqual(graph.unlinked, ["%1", "%2", "%3"])
})

test("dispatcher name held by nobody and no parent pane: unlinked", () => {
  const graph = buildAgentGraph([agent("%3", { dispatcher: "ghost" })])
  assert.deepEqual(graph.unlinked, ["%3"])
  assert.equal(graph.nodes.size, 1)
})

test("an agent never matches its own holder name", () => {
  const graph = buildAgentGraph([agent("%3", { holder: "self", dispatcher: "self" })])
  assert.equal(graph.edges.length, 0)
})

test("orphan: a parent pane that is gone becomes one shared ghost root", () => {
  const graph = buildAgentGraph([
    agent("%4", { parentPane: "%12", dispatcher: "old-lead" }),
    agent("%5", { parentPane: "%12", dispatcher: "old-lead" }),
  ])
  const ghost = graph.nodes.get(ghostId("%12"))
  assert.equal(ghost?.kind, "ghost")
  assert.equal(ghost?.kind === "ghost" && ghost.reason, "gone")
  assert.deepEqual(ghost?.kind === "ghost" && ghost.dispatchers, [{ name: "old-lead", holders: 0 }])
  assert.deepEqual(graph.roots, [ghostId("%12")])
  assert.deepEqual(graph.children.get(ghostId("%12")), ["%4", "%5"])
  assert.deepEqual(graph.edges.map((edge) => edge.state), ["gone", "gone"])
})

test("gone parent + dispatcher held by several panes: a gone edge whose ghost counts the holders (PR #538 review)", () => {
  const graph = buildAgentGraph([
    agent("%1", { holder: "k9lz" }),
    agent("%2", { holder: "k9lz" }),
    agent("%4", { parentPane: "%12", dispatcher: "k9lz" }),
  ])
  assert.equal(edgeTo(graph, "%4")?.state, "gone")
  const ghost = graph.nodes.get(ghostId("%12"))
  assert.deepEqual(ghost?.kind === "ghost" && ghost.dispatchers, [{ name: "k9lz", holders: 2 }])
  assert.equal(ghost?.kind === "ghost" && ghostNameText(ghost), "k9lz held by 2 panes")
  // No name edge to either holder: ruling 3.
  assert.equal(graph.edges.some((edge) => edge.from === "%1" || edge.from === "%2"), false)
  assert.deepEqual(graph.unlinked, ["%1", "%2"])
})

test("a shared ghost reads every child: the first child's empty dispatcher does not hide a sibling's (PR #538 re-review)", () => {
  const graph = buildAgentGraph([
    agent("%1", { holder: "k9lz" }),
    agent("%2", { holder: "k9lz" }),
    agent("%4", { parentPane: "%12" }),
    agent("%5", { parentPane: "%12", dispatcher: "k9lz" }),
    agent("%6", { parentPane: "%12", dispatcher: "old-lead" }),
    agent("%7", { parentPane: "%12", dispatcher: "k9lz" }),
  ])
  const ghost = graph.nodes.get(ghostId("%12"))
  assert.deepEqual(ghost?.kind === "ghost" && ghost.dispatchers, [
    { name: "k9lz", holders: 2 },
    { name: "old-lead", holders: 0 },
  ])
  assert.equal(ghost?.kind === "ghost" && ghostNameText(ghost), "k9lz held by 2 panes; old-lead held by no live pane")
  assert.deepEqual(graph.children.get(ghostId("%12")), ["%4", "%5", "%6", "%7"])
})

test("ghost wording: no dispatcher, and a dispatcher no live pane holds", () => {
  assert.equal(ghostNameText({ dispatchers: [] }), "no dispatcher recorded")
  const graph = buildAgentGraph([agent("%4", { parentPane: "%12", dispatcher: "old-lead" })])
  const ghost = graph.nodes.get(ghostId("%12"))
  assert.equal(ghost?.kind === "ghost" && ghostNameText(ghost), "old-lead held by no live pane")
})

test("a gone parent pane with a single name match is drawn by name instead of a ghost", () => {
  const graph = buildAgentGraph([agent("%1", { holder: "lead" }), agent("%4", { parentPane: "%12", dispatcher: "lead" })])
  assert.equal(edgeTo(graph, "%4")?.state, "name")
  assert.equal(graph.nodes.has(ghostId("%12")), false)
})

test("a parent pane that runs no agent is a shell ghost with its command", () => {
  const graph = buildAgentGraph([agent("%4", { parentPane: "%3", dispatcher: "lead" }), agent("%1", { holder: "lead" })], {
    "%3": { paneId: "%3", session: "xx", windowName: "shell", command: "zsh" },
  })
  const ghost = graph.nodes.get(ghostId("%3"))
  assert.equal(ghost?.kind === "ghost" && ghost.reason, "shell")
  assert.equal(ghost?.kind === "ghost" && ghost.shell?.command, "zsh")
  assert.equal(edgeTo(graph, "%4")?.state, "shell")
})

test("two-node cycle: the loop is cut at the lowest pane id, which becomes a root", () => {
  const graph = buildAgentGraph([agent("%9", { parentPane: "%10" }), agent("%10", { parentPane: "%9" })])
  assert.deepEqual([...graph.cycles], [["%9", "%10"]])
  assert.deepEqual(graph.roots, ["%9"])
  assert.deepEqual(graph.children.get("%9"), ["%10"])
  assert.equal(graph.edges.length, 1)
})

test("self cycle: a pane that names itself is cut and left unlinked", () => {
  const graph = buildAgentGraph([agent("%4", { parentPane: "%4" })])
  assert.deepEqual([...graph.cycles], [["%4", "%4"]])
  assert.deepEqual(graph.unlinked, ["%4"])
})

test("a cycle below a root chain: only the loop edge is dropped", () => {
  // %1 -> %2 -> %3 -> %2 (loop between %2 and %3), and %5 hangs off %3.
  const graph = buildAgentGraph([
    agent("%1"),
    agent("%2", { parentPane: "%3" }),
    agent("%3", { parentPane: "%2" }),
    agent("%5", { parentPane: "%3" }),
  ])
  assert.deepEqual([...graph.cycles], [["%2", "%3"]])
  assert.deepEqual(graph.roots, ["%2"])
  assert.deepEqual(graph.children.get("%3"), ["%5"])
  assert.deepEqual(graph.unlinked, ["%1"])
})

test("a cross-session lineage stays one tree, and the session filter sees every session in it", () => {
  const graph = buildAgentGraph([
    agent("%1", { holder: "lead", tmuxSession: "gate" }),
    agent("%2", { holder: "worker", parentPane: "%1", dispatcher: "lead", tmuxSession: "gate" }),
    agent("%3", { parentPane: "%2", dispatcher: "worker", tmuxSession: "gate-2" }),
  ])
  assert.deepEqual(graph.roots, ["%1"])
  assert.deepEqual([...treeSessions(graph, "%1")].sort(), ["gate", "gate-2"])
  assert.deepEqual(outlineOrder(graph, graph.roots), [
    { id: "%1", depth: 0 },
    { id: "%2", depth: 1 },
    { id: "%3", depth: 2 },
  ])
})

test("layout: columns by depth, leaves in rows, a parent centred on its children", () => {
  const graph = buildAgentGraph(LIVE)
  const { placed, width, height } = layoutForest(graph, graph.roots)
  const lead = placed.get("%0")!
  const kids = ["%30", "%32", "%31"].map((id) => placed.get(id)!)
  assert.deepEqual(kids.map((p) => [p.x, p.y]), [
    [COLUMN, 0],
    [COLUMN, NODE_H + ROW_GAP],
    [COLUMN, 2 * (NODE_H + ROW_GAP)],
  ])
  assert.equal(lead.x, 0)
  assert.equal(lead.y, NODE_H + ROW_GAP)
  assert.equal(width, COLUMN + 232)
  assert.equal(height, 3 * NODE_H + 2 * ROW_GAP)
  assert.match(edgePath(lead, kids[0]!), /^M232 108 C/)
})

test("layout: trees stack with a gap and a ghost is centred with its own height", () => {
  const graph = buildAgentGraph([agent("%1"), agent("%2", { parentPane: "%1" }), agent("%4", { parentPane: "%12" })])
  const { placed } = layoutForest(graph, graph.roots)
  const second = NODE_H + ROW_GAP + TREE_GAP
  assert.equal(placed.get("%4")!.y, second)
  assert.equal(placed.get(ghostId("%12"))!.y, second + (NODE_H - GHOST_H) / 2)
  assert.equal(placed.get(ghostId("%12"))!.height, GHOST_H)
})

test("an empty forest lays out to nothing", () => {
  const graph = buildAgentGraph([])
  assert.deepEqual(layoutForest(graph, graph.roots), { placed: new Map(), width: 0, height: 0 })
})

test("discovery reads the dispatch options and names non-agent parents from the same rows", () => {
  const row = (paneId: string, command: string, parent: string, dispatcher: string, holder: string, issue: string) =>
    ["xx", "1", "@1", "w", "0", paneId, "1", command, "/p", "t", "", "9", "/s", "", "", parent, dispatcher, holder, issue].join("\t")
  const { panes } = parseTmuxPanes([row("%3", "zsh", "", "", "", ""), row("%4", "pi", "%3", "lead", "w4", "XTRM-1")].join("\n"))
  assert.equal(panes[1]!.parentPane, "%3")
  assert.equal(panes[1]!.dispatcher, "lead")
  assert.equal(panes[1]!.holder, "w4")
  assert.equal(panes[1]!.issue, "XTRM-1")
  assert.equal(panes[0]!.parentPane, null)
  assert.deepEqual(nonAgentParents(panes, new Set(["%4"])), { "%3": { paneId: "%3", session: "xx", windowName: "w", command: "zsh" } })
  // A parent that runs an agent is not listed: the graph has a real node for it.
  assert.deepEqual(nonAgentParents(panes, new Set(["%3", "%4"])), {})
})
