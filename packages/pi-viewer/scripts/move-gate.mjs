// Browser half of the move gate (XTRM-1166). Run it through scripts/move-gate.sh, which owns the private tmux
// server, the scratch repo, the agents and the cleanup; this file drives the page and reads tmux with -S on
// the private socket only.
import { execFileSync } from "node:child_process"
import { mkdirSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright")
const URL = process.env.PI_VIEWER_URL
const SOCK = process.env.GATE_SOCKET
const AUDIT = process.env.GATE_AUDIT
const A = process.env.GATE_A
const B = process.env.GATE_B
if (!URL || !SOCK || !AUDIT || !A || !B) throw new Error("run through scripts/move-gate.sh")
const out = process.argv[2]
if (out) mkdirSync(out, { recursive: true })

let failures = 0
const check = (name, ok, detail = "") => {
  if (!ok) failures += 1
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${!ok && detail ? ` -- ${detail}` : ""}`)
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const tmux = (...args) => execFileSync("tmux", ["-S", SOCK, ...args], { encoding: "utf8" })

/** Every agent pane by branch: where it is now. */
function where() {
  const map = {}
  for (const line of tmux("list-panes", "-a", "-F", "#{@agent_branch}\t#{pane_id}\t#{session_name}\t#{window_id}\t#{window_panes}").split("\n")) {
    const [branch, paneId, session, windowId, windowPanes] = line.split("\t")
    if (branch) map[branch] = { paneId, session, windowId, windowPanes: Number(windowPanes) }
  }
  return map
}
/**
 * Every pane's @agent_* options, as `show-options -p` prints them: the identity a move must not change.
 * @agent_state and @agent_last_transition are left out: they are the runtime's status and its clock, which
 * it changes on its own (seen in the gate: one timestamp on every pane, moved or not).
 */
function identity() {
  const map = {}
  for (const { paneId } of Object.values(where())) {
    map[paneId] = tmux("show-options", "-p", "-t", paneId)
      .split("\n")
      .filter((l) => l.startsWith("@agent_") && !l.startsWith("@agent_state ") && !l.startsWith("@agent_last_transition "))
      .sort()
      .join("\n")
  }
  return map
}
async function until(test, ms = 10_000) {
  for (let t = 0; t < ms; t += 250) {
    if (test()) return true
    await sleep(250)
  }
  return test()
}

const start = where()
const a = start["xt/mva"]
const b = start["xt/mvb"]
const c = start["xt/mvc"]
check("fixture: mva and mvb share one window in A, mvc is alone in B", !!a && !!b && !!c && a.windowId === b.windowId && a.session === A && c.session === B, JSON.stringify(start))
// The runtimes stamp @agent_instance_id once they start: the identity is read after every pane has one.
check("fixture: every runtime has stamped its @agent_instance_id", await until(() => Object.values(identity()).every((text) => text.includes("@agent_instance_id")), 60_000), JSON.stringify(identity()))
const ids = identity()
check("fixture: every agent pane carries @agent_* options", Object.values(ids).every((text) => text.includes("@agent_branch")), JSON.stringify(ids))
const sameIdentity = (step) => {
  const now = identity()
  const diff = []
  for (const pane of new Set([...Object.keys(ids), ...Object.keys(now)])) {
    const was = new Set((ids[pane] ?? "").split("\n"))
    const is = new Set((now[pane] ?? "").split("\n"))
    for (const line of was) if (!is.has(line)) diff.push(`${pane} - ${line}`)
    for (const line of is) if (!was.has(line)) diff.push(`${pane} + ${line}`)
  }
  check(`${step}: @agent_* unchanged on every pane`, diff.length === 0, diff.join(" | "))
}

const browser = await chromium.launch()
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
await ctx.addInitScript(() => localStorage.setItem("pi-viewer-theme", "dark"))
const p = await ctx.newPage()
const errors = []
p.on("pageerror", (e) => errors.push(String(e)))
await p.goto(URL)
await p.waitForSelector(`[data-key="p:${c.paneId}"]`, { timeout: 30_000 })
// Desktop shots are cropped to the sidebar and the menus, so no transcript text lands in a PR.
const shot = async (name, tag = "1440-dark") => out && (await p.screenshot({ path: `${out}/xtrm-1166-${name}-${tag}.png`, clip: { x: 0, y: 0, width: 760, height: 520 } }))

/** Opens a row's Move submenu and clicks one of its items. `ready` names rows the sidebar must show first. */
async function moveFrom(rowKey, menuKind, itemId, shotName, ready = []) {
  for (const key of ready) await p.locator(`[role="treeitem"][data-key="${key}"]`).waitFor({ timeout: 15_000 }).catch(() => undefined)
  const row = p.locator(`[role="treeitem"][data-key="${rowKey}"]`)
  await row.waitFor({ timeout: 15_000 })
  await row.click({ button: "right" })
  const menu = p.locator(`[data-row-menu="${menuKind}"]`)
  await menu.waitFor()
  await menu.locator('[data-menu-item="move"]').hover()
  const sub = p.locator("[data-row-submenu]")
  await sub.waitFor()
  if (shotName) await shot(shotName)
  const item = sub.locator(`[data-menu-item="${itemId}"]`)
  const found = (await item.count()) > 0
  check(`${menuKind} Move submenu offers ${itemId}`, found, await sub.innerText())
  if (found) await item.click()
  else await p.keyboard.press("Escape")
}
async function toast() {
  await p.getByTestId("move-toast").waitFor({ timeout: 15_000 }).catch(() => undefined)
  return (await p.getByTestId("move-toast").count()) ? await p.getByTestId("move-toast").innerText() : ""
}
async function undoBy(how) {
  if (how === "button") await p.locator("[data-move-undo]").click()
  else {
    await p.locator("body").click({ position: { x: 1300, y: 860 } })
    await p.keyboard.press("Control+z")
  }
  await p.getByTestId("move-toast").waitFor({ state: "detached", timeout: 10_000 }).catch(() => undefined)
}
const urlParam = (key) => new globalThis.URL(p.url()).searchParams.get(key)

// 1. move-window: A's window (two agents, so it has a row) to session B; Undo with the button.
await moveFrom(`w:${A}:${a.windowId}`, "window", `move-to:${B}`, "submenu-window")
let text = await toast()
check("move-window: the toast names the move and offers Undo", /^Moved .* to /.test(text) && /Undo/.test(text), text)
check("move-window: the window is in B with both agents, same window id", await until(() => where()["xt/mva"].session === B && where()["xt/mvb"].windowId === a.windowId), JSON.stringify(where()))
check("move-window: the selection follows the window", await until(() => urlParam("w") === a.windowId), p.url())
sameIdentity("move-window")
await shot("toast")
await undoBy("button")
check("move-window undo: the window is back in A", await until(() => where()["xt/mva"].session === A && where()["xt/mvb"].session === A), JSON.stringify(where()))
sameIdentity("move-window undo")

// The Move destinations come from tmux itself (/api/topology), so the probe window, which holds no agent, is one.
{
  const probe = tmux("list-windows", "-t", "=probe", "-F", "#{window_id}").trim()
  await p.locator(`[role="treeitem"][data-key="p:${b.paneId}"]`).click({ button: "right" })
  await p.locator('[data-row-menu="pane"] [data-menu-item="move"]').hover()
  await p.locator("[data-row-submenu]").waitFor()
  check("a window without an agent (probe) is offered as a Move destination", (await p.locator(`[data-row-submenu] [data-menu-item="move-to:${probe}"]`).count()) === 1, await p.locator("[data-row-submenu]").innerText())
  await p.keyboard.press("Escape")
  await p.keyboard.press("Escape")
  await p.locator('[data-row-menu="pane"]').waitFor({ state: "hidden" }).catch(() => undefined)
}

// 2. join-pane: mvc (alone in B, B's only window) joins A's window; B ends. Undo with mod+z recreates B.
await moveFrom(`p:${c.paneId}`, "pane", `move-to:${a.windowId}`, "submenu-pane", [`s:${A}`, `w:${A}:${a.windowId}`, `s:${B}`])
text = await toast()
check("join: the pane is in A's window", await until(() => where()["xt/mvc"].windowId === a.windowId), JSON.stringify(where()))
check("join: the selection follows the pane", await until(() => urlParam("p") === c.paneId), p.url())
check("join: the toast names the agent and the window", /^Moved .* to /.test(text), text)
sameIdentity("join")
await undoBy("key")
check("join undo (mod+z): the pane is back in a session named B, alone", await until(() => where()["xt/mvc"].session === B && where()["xt/mvc"].windowPanes === 1), JSON.stringify(where()))
sameIdentity("join undo")

// 2b. break-pane across sessions for a sole pane: tmux relinks the SAME window (same @N) into A. It must land
// (#531 delta review), and its Undo recreates B, which ended with it.
const soleBefore = where()["xt/mvc"].windowId
await moveFrom(`p:${c.paneId}`, "pane", `move-new-window:${A}`, undefined, [`s:${A}`, `s:${B}`])
text = await toast()
check("sole pane to a new window in A: it lands in A (the move is not reported as failed)", await until(() => where()["xt/mvc"].session === A) && /^Moved /.test(text), `${text} ${JSON.stringify(where())}`)
check("sole pane to a new window in A: tmux kept its window id", where()["xt/mvc"].windowId === soleBefore, JSON.stringify({ soleBefore, now: where() }))
sameIdentity("sole-pane cross-session break")
await undoBy("button")
check("sole pane undo: back in a session named B, alone", await until(() => where()["xt/mvc"].session === B && where()["xt/mvc"].windowPanes === 1), JSON.stringify(where()))
sameIdentity("sole-pane cross-session undo")

// 3. break-pane: mvb leaves A's shared window for a new window in A; Undo joins it back.
await moveFrom(`p:${b.paneId}`, "pane", `move-new-window:${A}`, undefined, [`s:${B}`, `w:${A}:${a.windowId}`])
await toast()
check("break: mvb is in a new window of A", await until(() => where()["xt/mvb"].session === A && where()["xt/mvb"].windowId !== a.windowId), JSON.stringify(where()))
sameIdentity("break")
await undoBy("button")
check("break undo: mvb is back in A's shared window", await until(() => where()["xt/mvb"].windowId === a.windowId), JSON.stringify(where()))
sameIdentity("break undo")

// 4. New session: mva leaves for a new session; Undo joins it back to its window.
await moveFrom(`p:${a.paneId}`, "pane", "move-new-session", undefined, [`w:${A}:${a.windowId}`])
await toast()
check("new session: mva is in a session that is neither A nor B", await until(() => ![A, B].includes(where()["xt/mva"].session)), JSON.stringify(where()))
check("new session: no placeholder window was left behind", tmux("list-panes", "-a", "-F", "#{pane_current_command}").split("\n").filter((x) => x === "sleep").length === 1, tmux("list-panes", "-a", "-F", "#{session_name} #{pane_current_command}"))
sameIdentity("new session")
await undoBy("button")
check("new session undo: mva is back in A's shared window", await until(() => where()["xt/mva"].windowId === a.windowId), JSON.stringify(where()))
check("new session undo: the session it left ended with it", await until(() => Object.values(where()).every((x) => x.session === A || x.session === B)), JSON.stringify(where()))
sameIdentity("new session undo")

// The audit file: one line per move, undos included, all ok.
const audit = readFileSync(AUDIT, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((l) => l.route === "/api/move")
check("one audit line per move and undo, all ok (10)", audit.length === 10 && audit.every((l) => l.outcome.status === "ok"), JSON.stringify(audit.map((l) => l.outcome)))
check("each audit line records the tmux calls it ran (argv starts with tmux)", audit.every((l) => l.argv[0] === "tmux"), JSON.stringify(audit.map((l) => l.argv.slice(0, 2))))
check("no page errors", errors.length === 0, JSON.stringify(errors))
await ctx.close()

// The menus in the light theme and on a phone (screenshots and layout only; nothing is moved).
for (const [w, h, theme] of [[1440, 900, "light"], [390, 844, "dark"], [390, 844, "light"]]) {
  const narrow = w < 768
  const tag = `${w}-${theme}`
  const cx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 1, hasTouch: narrow, isMobile: narrow })
  await cx.addInitScript((t) => {
    localStorage.setItem("pi-viewer-theme", t)
    localStorage.removeItem("pi-viewer-sidebar")
    localStorage.removeItem("xtrm.console.layout.v1")
  }, theme)
  const q = await cx.newPage()
  const errs = []
  q.on("pageerror", (e) => errs.push(String(e)))
  await q.goto(URL)
  if (narrow) await q.getByTestId("sidebar-reopen").click()
  const row = q.locator(`[role="treeitem"][data-key="p:${b.paneId}"]`)
  await row.waitFor({ timeout: 15_000 })
  await q.waitForTimeout(500)
  await row.scrollIntoViewIfNeeded()
  if (narrow) {
    const box = await row.boundingBox()
    check(`${tag} the agent row is on screen in the drawer`, !!box)
    if (!box) {
      await cx.close()
      continue
    }
    const cdp = await cx.newCDPSession(q)
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x + 40, y: box.y + box.height / 2 }] })
    await q.waitForTimeout(750)
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
  } else {
    await row.click({ button: "right" })
  }
  const menu = q.locator('[data-row-menu="pane"]')
  await menu.waitFor({ timeout: 5_000 }).catch(() => undefined)
  check(`${tag} the agent row menu has Move to`, (await menu.locator('[data-menu-item="move"]').count()) === 1)
  if (narrow) await menu.locator('[data-menu-item="move"]').click()
  else await menu.locator('[data-menu-item="move"]').hover()
  const sub = q.locator("[data-row-submenu]")
  await sub.waitFor({ timeout: 5_000 }).catch(() => undefined)
  check(`${tag} the Move submenu opens and lists New session`, (await sub.count()) > 0 && /New session/.test(await sub.innerText()))
  check(`${tag} the page fits the width`, await q.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
  if (out) await q.screenshot({ path: `${out}/xtrm-1166-submenu-pane-${tag}.png`, ...(narrow ? {} : { clip: { x: 0, y: 0, width: 760, height: 520 } }) })
  check(`${tag} no page errors`, errs.length === 0, JSON.stringify(errs))
  await cx.close()
}

await browser.close()
console.log(failures ? `${failures} check(s) failed` : "all checks passed")
process.exit(failures ? 1 : 0)
