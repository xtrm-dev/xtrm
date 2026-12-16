import assert from "node:assert/strict"
import test from "node:test"

import { readFileSync } from "node:fs"
import { createRequire } from "node:module"

import { LONG_PRESS_MS, menuFor, plusLabel, type MenuEntry, type MenuItem } from "../src/lib/menus.ts"
import type { ActivationPhase } from "../src/shared/specialists.ts"

const items = (entries: MenuEntry[]) => entries.filter((e): e is MenuItem => e.type === "item")
const labels = (entries: MenuEntry[]) => entries.map((e) => (e.type === "separator" ? "--" : e.label))

const pane = {
  kind: "pane" as const,
  session: "xx",
  windowIndex: 2,
  windowName: "workers",
  paneId: "%16",
  cwd: "/home/u/dev/xtrm/packages/threads",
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
  assert.deepEqual(labels(m), ["New window in xx", "--", "Move window here", "--", "Copy session name"])
  assert.equal(items(m)[0]!.disabled, undefined)
  assert.deepEqual(items(m)[0]!.action, { kind: "create", placement: { kind: "window", session: "xx" } })
  assert.equal(items(m)[1]!.disabled, true, "no other session: Move window here is off with its reason")
  assert.equal(items(m)[1]!.detail, "no window in another session")
  assert.deepEqual(items(m)[2]!.action, { kind: "copy", text: "xx" })
})

test("a, window row: Add pane to this window opens a pane placement in session:index; copy the target", () => {
  const m = menuFor({ kind: "window", session: "xx", windowIndex: 2, windowName: "workers" })
  assert.deepEqual(labels(m), ["Add pane to this window", "--", "Copy target"])
  assert.deepEqual(items(m)[0]!.action, { kind: "create", placement: { kind: "pane", session: "xx", window: 2 } })
  assert.deepEqual(items(m)[1]!.action, { kind: "copy", text: "xx:2" })
})

test("a', agent row: Add pane beside opens a pane placement in the pane's window; Copy submenu", () => {
  const m = menuFor(pane)
  assert.deepEqual(labels(m), ["Add pane beside", "--", "Copy", "--", "Close thread…"])
  assert.deepEqual(items(m)[0]!.action, { kind: "create", placement: { kind: "pane", session: "xx", window: 2 } })
  const sub = m[2]
  assert.ok(sub && sub.type === "submenu")
  assert.deepEqual(
    items(sub.items).map((i) => [i.label, i.action]),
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
  assert.deepEqual(items(sub.items).map((i) => i.label), ["Pane id", "Path"])
  assert.deepEqual(items(sub.items)[1]!.action, { kind: "copy", text: pane.cwd })
})

test("every create item is enabled with no reason (CORE-2826 merged); Close thread… only on agent rows", () => {
  const agentMenu = menuFor(pane)
  for (const m of [menuFor({ kind: "sessions" }), menuFor({ kind: "session", session: "s" }), menuFor({ kind: "window", session: "s", windowIndex: 1, windowName: "w" }), agentMenu]) {
    const create = items(m).filter((i) => i.action.kind === "create")
    assert.equal(create.length, 1)
    assert.equal(create[0]!.disabled, undefined)
    assert.equal(create[0]!.detail, undefined)
    assert.equal(labels(m).some((l) => /close/i.test(l)), m === agentMenu)
  }
})

test("XTRM-1172: Close thread… is the danger item, last, after a separator, and opens the close dialog", () => {
  const m = menuFor({ ...pane, status: "idle" })
  const last = m.at(-1)!
  assert.equal(m.at(-2)!.type, "separator")
  assert.ok(last.type === "item")
  assert.equal(last.label, "Close thread…")
  assert.equal(last.danger, true)
  assert.equal(last.disabled, undefined)
  assert.deepEqual(last.action, { kind: "close", paneId: "%16" })
})

test("XTRM-1172: Close thread… is off with its reason while the agent works, and without a worktree", () => {
  const working = menuFor({ ...pane, status: "working" }).at(-1)!
  assert.ok(working.type === "item")
  assert.equal(working.disabled, true)
  assert.equal(working.detail, "agent is working")
  const bare = menuFor({ ...pane, worktree: null, status: "idle" }).at(-1)!
  assert.ok(bare.type === "item")
  assert.equal(bare.disabled, true)
  assert.equal(bare.detail, "no worktree")
})

const places = [
  { session: "xx", windows: [{ id: "@1", index: 1, name: "threads" }, { id: "@2", index: 2, name: "workers" }] },
  { session: "yy", windows: [{ id: "@5", index: 1, name: "" }] },
]
const sub = (m: MenuEntry[], id: string) => {
  const entry = m.find((e) => e.type === "submenu" && e.id === id)
  assert.ok(entry && entry.type === "submenu", `submenu ${id}`)
  return entry
}
const subLabels = (s: { items: (MenuItem | { type: "separator" })[] }) => s.items.map((e) => (e.type === "separator" ? "--" : e.label))

test("pane row: Move to lists windows grouped by session, each with New window in <s>, then New session", () => {
  const m = menuFor({ ...pane, windowId: "@2", alone: false, places })
  assert.deepEqual(labels(m), ["Add pane beside", "Move to", "--", "Copy", "--", "Close thread…"])
  const move = sub(m, "move")
  assert.deepEqual(subLabels(move), ["xx › threads", "New window in xx", "--", "yy › window 1", "New window in yy", "--", "New session"])
  const acts = items(move.items).map((i) => i.action)
  assert.deepEqual(acts[0], { kind: "move", request: { paneId: "%16", to: { kind: "window", windowId: "@1" } }, to: "xx › threads" })
  assert.deepEqual(acts[1], { kind: "move", request: { paneId: "%16", to: { kind: "new-window", session: "xx" } }, to: "a new window in xx" })
  assert.deepEqual(acts.at(-1), { kind: "move", request: { paneId: "%16", to: { kind: "new-session" } }, to: "a new session" })
})

test("pane row: a pane alone in its window gets no New window in its own session", () => {
  const move = sub(menuFor({ ...pane, windowId: "@2", alone: true, places }), "move")
  assert.ok(!subLabels(move).includes("New window in xx"))
  assert.ok(subLabels(move).includes("New window in yy"))
})

test("window row: Move window to lists the other sessions, then New session", () => {
  const m = menuFor({ kind: "window", session: "xx", windowIndex: 2, windowName: "workers", windowId: "@2", places })
  assert.deepEqual(labels(m), ["Add pane to this window", "Move window to", "--", "Copy target"])
  const move = sub(m, "move")
  assert.deepEqual(subLabels(move), ["yy", "--", "New session"])
  assert.deepEqual(items(move.items)[0]!.action, { kind: "move", request: { windowId: "@2", to: { kind: "session", session: "yy" } }, to: "yy" })
})

test("session row: Move window here lists the windows of the other sessions", () => {
  const move = sub(menuFor({ kind: "session", session: "yy", places }), "move-here")
  assert.deepEqual(subLabels(move), ["xx › threads", "xx › workers"])
  assert.deepEqual(items(move.items)[1]!.action, { kind: "move", request: { windowId: "@2", to: { kind: "session", session: "yy" } }, to: "yy" })
})

test("a window without an agent is a Move destination, but is not offered as a window to move", () => {
  const withProbe = [...places, { session: "probe", windows: [{ id: "@0", index: 1, name: "sleep", agent: false }] }]
  const paneMove = sub(menuFor({ ...pane, windowId: "@2", alone: false, places: withProbe }), "move")
  assert.ok(subLabels(paneMove).includes("probe › sleep"))
  assert.deepEqual(items(paneMove.items).find((i) => i.label === "probe › sleep")!.action, { kind: "move", request: { paneId: "%16", to: { kind: "window", windowId: "@0" } }, to: "probe › sleep" })
  const here = sub(menuFor({ kind: "session", session: "yy", places: withProbe }), "move-here")
  assert.ok(!subLabels(here).some((l) => l.startsWith("probe")), JSON.stringify(subLabels(here)))
  const windowMove = sub(menuFor({ kind: "window", session: "xx", windowIndex: 2, windowName: "workers", windowId: "@2", places: withProbe }), "move")
  assert.ok(subLabels(windowMove).includes("probe"), "a session with no agent is a destination for a window")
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

const activation = (phase: ActivationPhase, askMessageId: string | null = null) => ({
  kind: "specialist" as const,
  paneId: "%16",
  rowKey: "a:%16:act:9a61d0c4",
  activationId: "act:9a61d0c4-77a1-4f1e-9a1f-1c2b3d4e5f60",
  specialist: "pr-reviewer",
  phase,
  askMessageId,
})

test("specialist row: open, copy the id, then the controls the state allows", () => {
  // A live activation can stop and nothing else; the id is copied whole.
  const live = menuFor(activation("running"))
  assert.deepEqual(labels(live), ["Open activation", "Copy activation id", "--", "Stop activation…"])
  assert.deepEqual(items(live).map((item) => item.action.kind), ["activation-open", "copy", "activation-stop"])
  assert.equal(items(live)[2]!.danger, true, "stop is the danger item, last")

  // A failed one retries; it cannot be stopped, because it is not running.
  const failed = menuFor(activation("failed"))
  assert.deepEqual(labels(failed), ["Open activation", "Copy activation id", "--", "Retry activation"])
  assert.equal(items(failed)[2]!.disabled, undefined)

  // Settled and waiting resume, both inside the activation where the prompt lives.
  for (const phase of ["settled", "stopped", "waiting"] as const) {
    const menu = menuFor(activation(phase))
    assert.deepEqual(labels(menu), ["Open activation", "Copy activation id", "--", "Resume…"], phase)
    assert.equal(items(menu)[2]!.action.kind, "activation-open")
  }
})

test("specialist row: a blocked activation offers Reply only when the ask id is known, and always Stop", () => {
  const blocked = menuFor(activation("needs_reply", "msg-1"))
  assert.deepEqual(labels(blocked), ["Open activation", "Copy activation id", "--", "Reply to the ask…", "--", "Stop activation…"])
  assert.equal(items(blocked)[2]!.action.kind, "activation-open")
  // Without the ask id the box could not send: the item is not offered at all.
  const noAsk = menuFor(activation("needs_reply", null))
  assert.deepEqual(labels(noAsk), ["Open activation", "Copy activation id", "--", "Stop activation…"])
})
