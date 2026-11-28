import assert from "node:assert/strict"
import test from "node:test"

import { menuFor, P2_REASON, plusLabel, type MenuEntry, type MenuItem } from "../src/lib/menus.ts"

const items = (entries: MenuEntry[]) => entries.filter((e): e is MenuItem => e.type === "item")
const labels = (entries: MenuEntry[]) => entries.map((e) => (e.type === "separator" ? "--" : e.label))

const pane = {
  kind: "pane" as const,
  session: "xx",
  windowIndex: 2,
  windowName: "workers",
  paneId: "%16",
  cwd: "/home/u/dev/xtrm/packages/pi-viewer",
  worktree: "/home/u/dev/xtrm/.xtrm/worktrees/x",
  branch: "xt/x",
}

test("Sessions header: New session disabled with the P2 reason, then fold controls", () => {
  const m = menuFor({ kind: "sessions" })
  assert.deepEqual(labels(m), ["New session", "--", "Collapse all", "Expand all"])
  const first = items(m)[0]!
  assert.equal(first.disabled, true)
  assert.equal(first.detail, P2_REASON)
  assert.deepEqual(items(m).slice(1).map((i) => i.action.kind), ["collapse-all", "expand-all"])
})

test("session row: New window in <s> disabled, copy the session name", () => {
  const m = menuFor({ kind: "session", session: "xx" })
  assert.deepEqual(labels(m), ["New window in xx", "--", "Copy session name"])
  assert.equal(items(m)[0]!.disabled, true)
  assert.deepEqual(items(m)[1]!.action, { kind: "copy", text: "xx" })
})

test("window row: Add pane to this window disabled, copy the session:index target", () => {
  const m = menuFor({ kind: "window", session: "xx", windowIndex: 2, windowName: "workers" })
  assert.deepEqual(labels(m), ["Add pane to this window", "--", "Copy target"])
  assert.deepEqual(items(m)[1]!.action, { kind: "copy", text: "xx:2" })
})

test("agent row: Add pane beside disabled, Copy submenu with pane id, worktree path and branch", () => {
  const m = menuFor(pane)
  assert.deepEqual(labels(m), ["Add pane beside", "--", "Copy"])
  const sub = m[2]
  assert.ok(sub && sub.type === "submenu")
  assert.deepEqual(
    sub.items.map((i) => [i.label, i.action]),
    [
      ["Pane id", { kind: "copy", text: "%16" }],
      ["Worktree path", { kind: "copy", text: "/home/u/dev/xtrm/.xtrm/worktrees/x" }],
      ["Branch", { kind: "copy", text: "xt/x" }],
    ],
  )
})

test("agent row without @agent_worktree copies the cwd as Path and omits Branch", () => {
  const m = menuFor({ ...pane, worktree: null, branch: null })
  const sub = m[2]
  assert.ok(sub && sub.type === "submenu")
  assert.deepEqual(sub.items.map((i) => i.label), ["Pane id", "Path"])
  assert.deepEqual(sub.items[1]!.action, { kind: "copy", text: pane.cwd })
})

test("P1 menus carry no launch, move or close action that could run", () => {
  for (const m of [menuFor({ kind: "sessions" }), menuFor({ kind: "session", session: "s" }), menuFor({ kind: "window", session: "s", windowIndex: 1, windowName: "w" }), menuFor(pane)]) {
    for (const i of items(m)) if (i.action.kind === "create") assert.equal(i.disabled, true)
    assert.ok(!labels(m).some((l) => /move|close/i.test(l)))
  }
})

test("the + tooltips name the structure and the P1 reason", () => {
  assert.equal(plusLabel("sessions"), `New thread in new session · ${P2_REASON}`)
  assert.equal(plusLabel("session"), `New thread in new window · ${P2_REASON}`)
  assert.equal(plusLabel("window"), `New thread in this window · ${P2_REASON}`)
})
