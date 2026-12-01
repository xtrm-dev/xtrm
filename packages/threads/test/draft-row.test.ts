// Where the New-thread draft row sits for each placement (XTRM-1168; design note XTRM-1078 §5.3).
import { strict as assert } from "node:assert"
import { test } from "node:test"

import { draftSlot } from "../src/lib/draft-row.ts"
import { buildTree, flatten } from "../src/lib/tree.ts"
import type { ViewerAgent, ViewerSession } from "../src/shared/types.ts"

function agent(paneId: string, windowIndex: number, paneIndex = 0): ViewerAgent {
  return {
    id: paneId, paneId, panePid: 1, provider: "pi", piPid: 2, tmuxSession: "", windowIndex, windowId: `@${windowIndex + 10}`, windowName: `w${windowIndex}`,
    paneIndex, name: `agent-${paneId}`, role: null, title: "", cwd: "/work", sessionFile: null, sessionId: null, sessionName: null, model: null,
    thinkingLevel: null, modifiedAt: 0, lastWriteAt: 0, eventCount: 0, status: "idle", statusNote: null,
  }
}
const session = (name: string, agents: ViewerAgent[]): ViewerSession => ({ name, serverId: "tmux:test", agents: agents.map((a) => ({ ...a, tmuxSession: name })), capturedAt: 0 })

// xx: window 0 holds %1 and %2, window 2 holds %3 and %4 (two window rows), window 1 holds %5 alone (no window
// row). yy: window 0 holds %7. Two multi-pane windows, so a pane draft must pick its own window's last pane.
const TREE = buildTree([
  session("xx", [agent("%1", 0, 0), agent("%2", 0, 1), agent("%5", 1), agent("%3", 2, 0), agent("%4", 2, 1)]),
  session("yy", [agent("%7", 0)]),
])
const open = flatten(TREE, new Set())
const keys = open.map((r) => r.key)

test("the fixture: xx has a window row for window 0 and a lone pane row for window 1", () => {
  assert.deepEqual(keys, ["s:xx", "w:xx:@10", "p:%1", "p:%2", "p:%5", "w:xx:@12", "p:%3", "p:%4", "s:yy", "p:%7"])
})

test("a new session: the top of the tree", () => {
  assert.deepEqual(draftSlot(open, { kind: "session" }), { at: "top" })
})

test("a new window: the last child of its session, at window level", () => {
  assert.deepEqual(draftSlot(open, { kind: "window", session: "xx" }), { at: "after", key: "p:%4", level: 2 })
  assert.deepEqual(draftSlot(open, { kind: "window", session: "yy" }), { at: "after", key: "p:%7", level: 2 })
})

test("a pane in a window with a row: the last child of that window, at pane level", () => {
  assert.deepEqual(draftSlot(open, { kind: "pane", session: "xx", window: 0 }), { at: "after", key: "p:%2", level: 3 })
  assert.deepEqual(draftSlot(open, { kind: "pane", session: "xx", window: 2 }), { at: "after", key: "p:%4", level: 3 })
})

test("a pane in a window whose one agent sits under the session: right after that agent, at its level", () => {
  assert.deepEqual(draftSlot(open, { kind: "pane", session: "xx", window: 1 }), { at: "after", key: "p:%5", level: 2 })
})

test("a pane in a window with no agent: the end of its session", () => {
  assert.deepEqual(draftSlot(open, { kind: "pane", session: "xx", window: 7 }), { at: "after", key: "p:%4", level: 2 })
})

test("a collapsed session or window: right under its row, so the draft stays visible", () => {
  const sessionClosed = flatten(TREE, new Set(["s:xx"]))
  assert.deepEqual(draftSlot(sessionClosed, { kind: "pane", session: "xx", window: 0 }), { at: "after", key: "s:xx", level: 2 })
  assert.deepEqual(draftSlot(sessionClosed, { kind: "window", session: "xx" }), { at: "after", key: "s:xx", level: 2 })
  const windowClosed = flatten(TREE, new Set(["w:xx:@10"]))
  assert.deepEqual(draftSlot(windowClosed, { kind: "pane", session: "xx", window: 0 }), { at: "after", key: "w:xx:@10", level: 3 })
  assert.deepEqual(draftSlot(windowClosed, { kind: "pane", session: "xx", window: 2 }), { at: "after", key: "p:%4", level: 3 }, "the other window is still open")
})

test("a session the tree does not show (no agent): the top, as a new session's", () => {
  assert.deepEqual(draftSlot(open, { kind: "window", session: "probe" }), { at: "top" })
  assert.deepEqual(draftSlot(open, { kind: "pane", session: "probe", window: 1 }), { at: "top" })
})
