import assert from "node:assert/strict"
import test from "node:test"

import { readFileSync } from "node:fs"
import { createRequire } from "node:module"

import { LONG_PRESS_MS, menuFor, plusLabel, type MenuEntry, type MenuItem } from "../src/lib/menus.ts"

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

test("Sessions header: New session is live (P2), then fold controls", () => {
  const m = menuFor({ kind: "sessions" })
  assert.deepEqual(labels(m), ["New session", "--", "Collapse all", "Expand all"])
  const first = items(m)[0]!
  assert.equal(first.disabled, undefined)
  assert.deepEqual(first.action, { kind: "create", placement: { kind: "session" } })
  assert.deepEqual(items(m).slice(1).map((i) => i.action.kind), ["collapse-all", "expand-all"])
})

test("b, session row: New window in <s> opens a window placement in that session; copy the session name", () => {
  const m = menuFor({ kind: "session", session: "xx" })
  assert.deepEqual(labels(m), ["New window in xx", "--", "Copy session name"])
  assert.equal(items(m)[0]!.disabled, undefined)
  assert.deepEqual(items(m)[0]!.action, { kind: "create", placement: { kind: "window", session: "xx" } })
  assert.deepEqual(items(m)[1]!.action, { kind: "copy", text: "xx" })
})

test("a, window row: Add pane to this window opens a pane placement in session:index; copy the target", () => {
  const m = menuFor({ kind: "window", session: "xx", windowIndex: 2, windowName: "workers" })
  assert.deepEqual(labels(m), ["Add pane to this window", "--", "Copy target"])
  assert.deepEqual(items(m)[0]!.action, { kind: "create", placement: { kind: "pane", session: "xx", window: 2 } })
  assert.deepEqual(items(m)[1]!.action, { kind: "copy", text: "xx:2" })
})

test("a', agent row: Add pane beside opens a pane placement in the pane's window; Copy submenu", () => {
  const m = menuFor(pane)
  assert.deepEqual(labels(m), ["Add pane beside", "--", "Copy"])
  assert.deepEqual(items(m)[0]!.action, { kind: "create", placement: { kind: "pane", session: "xx", window: 2 } })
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

test("every create item is enabled with no reason (CORE-2826 merged); no move or close yet", () => {
  for (const m of [menuFor({ kind: "sessions" }), menuFor({ kind: "session", session: "s" }), menuFor({ kind: "window", session: "s", windowIndex: 1, windowName: "w" }), menuFor(pane)]) {
    const create = items(m).filter((i) => i.action.kind === "create")
    assert.equal(create.length, 1)
    assert.equal(create[0]!.disabled, undefined)
    assert.equal(create[0]!.detail, undefined)
    assert.ok(!labels(m).some((l) => /move|close/i.test(l)))
  }
})

test("the + tooltips name the structure they add", () => {
  assert.equal(plusLabel("sessions"), "New thread in new session")
  assert.equal(plusLabel("session"), "New thread in new window")
  assert.equal(plusLabel("window"), "New thread in this window")
})

test("the viewer's long press before the chunk equals Base UI's own after it (pinned, #529 review)", () => {
  const require = createRequire(import.meta.url)
  const entry = require.resolve("@base-ui/react/context-menu")
  const trigger = readFileSync(entry.replace(/context-menu[\\/].*$/, "context-menu/trigger/ContextMenuTrigger.js"), "utf8")
  const match = /LONG_PRESS_DELAY = (\d+)/.exec(trigger)
  assert.ok(match, "Base UI's ContextMenuTrigger no longer declares LONG_PRESS_DELAY: re-check the long press")
  assert.equal(Number(match[1]), LONG_PRESS_MS)
})
