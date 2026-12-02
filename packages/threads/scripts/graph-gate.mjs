// Browser half of the agent graph gate (XTRM-1181). Run it through scripts/graph-gate.sh, which owns the
// private tmux server, the scratch repo and HOME, the agents and the cleanup; this file only reads tmux
// (with -S on the private socket) and drives the page.
import { execFileSync } from "node:child_process"
import { mkdirSync } from "node:fs"
import { createRequire } from "node:module"
import { paneOnServer } from "../src/shared/agent-key.ts"

const require = createRequire(import.meta.url)
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright")
const URL = process.env.PI_VIEWER_URL
const SOCK = process.env.GATE_SOCKET
const LEAD = process.env.GATE_LEAD
const WORKER = process.env.GATE_WORKER
const CHILD = process.env.GATE_CHILD
const STRAY = process.env.GATE_STRAY
const SHELL = process.env.GATE_SHELL
if (!URL || !SOCK || !LEAD || !WORKER || !CHILD || !STRAY || !SHELL) throw new Error("run through scripts/graph-gate.sh")
const out = process.argv[2]
if (out) mkdirSync(out, { recursive: true })

let failures = 0
const check = (name, ok, detail = "") => {
  if (!ok) failures += 1
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${!ok && detail ? ` -- ${detail}` : ""}`)
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const tmux = (...args) => execFileSync("tmux", ["-S", SOCK, ...args], { encoding: "utf8" }).trim()
const sessionOf = (pane) => tmux("display-message", "-p", "-t", pane, "#{session_name}")

async function until(test, ms = 15_000) {
  for (let t = 0; t < ms; t += 250) {
    if (await test()) return true
    await sleep(250)
  }
  return !!(await test())
}

// The server side first: discovery lists the four agents with their options, and names the shell parent.
let payload = null
const listed = await until(async () => {
  payload = await (await fetch(`${URL}api/sessions`)).json().catch(() => null)
  const panes = new Set((payload?.sessions ?? []).flatMap((s) => s.agents.map((a) => a.paneId)))
  return [LEAD, WORKER, CHILD, STRAY].every((pane) => panes.has(pane))
}, 60_000)
check("discovery lists lead, worker, child and stray", listed, JSON.stringify(payload?.sessions?.map((s) => [s.name, s.agents.map((a) => a.paneId)])))
const agents = (payload?.sessions ?? []).flatMap((s) => s.agents)
const byPane = Object.fromEntries(agents.map((a) => [a.paneId, a]))
check("worker carries parentPane, dispatcher and issue", byPane[WORKER]?.parentPane === LEAD && byPane[WORKER]?.dispatcher === "gate-lead" && !!byPane[WORKER]?.issue, JSON.stringify(byPane[WORKER] ?? null))
check("lead carries its holder", byPane[LEAD]?.holder === "gate-lead", JSON.stringify(byPane[LEAD]?.holder))
check("parentPanes names the shell pane from the same list-panes rows", payload?.parentPanes?.[paneOnServer(byPane[STRAY] ?? {}, SHELL)]?.session === "probe", JSON.stringify(payload?.parentPanes ?? null))

const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {})
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
await ctx.addInitScript(() => localStorage.setItem("threads-theme", "dark"))
const p = await ctx.newPage()
const errors = []
p.on("pageerror", (error) => errors.push(String(error)))
await p.goto(URL)
await p.getByTestId("graph-button").waitFor({ timeout: 15_000 })

// The button opens the graph and writes view=graph into the URL.
await p.getByTestId("graph-button").click()
check("button: the graph opens", await until(() => p.getByTestId("graph-canvas").isVisible()))
check("button: the URL carries view=graph", new globalThis.URL(p.url()).searchParams.get("view") === "graph", p.url())
check("button: pressed while open", (await p.getByTestId("graph-button").getAttribute("aria-pressed")) === "true")

const nodeKey = (id) => id.startsWith("ghost:")
  ? `ghost:${paneOnServer(byPane[STRAY] ?? {}, id.slice(6))}`
  : paneOnServer(byPane[id] ?? {}, id)
const card = (id) => p.locator(`[data-node=${JSON.stringify(nodeKey(id))}]`)
const edge = (from, to) => p.locator(`path[data-from=${JSON.stringify(nodeKey(from))}][data-to=${JSON.stringify(nodeKey(to))}]`)
check("edge lead -> worker is drawn and agrees", (await edge(LEAD, WORKER).getAttribute("data-edge").catch(() => null)) === "agree")
check("edge worker -> child (across sessions) is drawn and agrees", (await edge(WORKER, CHILD).getAttribute("data-edge").catch(() => null)) === "agree")
check("edge shell ghost -> stray is drawn as shell", (await edge(`ghost:${SHELL}`, STRAY).getAttribute("data-edge").catch(() => null)) === "shell")
check("the shell parent is a ghost card", await card(`ghost:${SHELL}`).and(p.locator('[data-ghost="shell"]')).isVisible())
check("exactly three edges", (await p.locator("path[data-edge]").count()) === 3, String(await p.locator("path[data-edge]").count()))
check("no agent is listed as unlinked", (await p.getByTestId("graph-unlinked").count()) === 0)
check("tree semantics: worker is level 2, child level 3", (await card(WORKER).getAttribute("aria-level")) === "2" && (await card(CHILD).getAttribute("aria-level")) === "3")

// Hover shows the evidence: both options and that they agree.
await card(WORKER).hover()
const tip = p.getByTestId("graph-evidence")
check("hover: the evidence names the live parent pane and the matching holder", (await until(() => tip.isVisible(), 3000)) && /live pane/.test(await tip.innerText()) && /parent's holder/.test(await tip.innerText()), await tip.innerText().catch(() => ""))
if (out) await p.screenshot({ path: `${out}/xtrm-1181-gate-hover-1440-dark.png` })
await p.mouse.move(5, 890)

// Session filter: the child's session keeps the whole lead lineage and hides the stray tree.
const childSession = sessionOf(CHILD)
await p.getByTestId(`graph-session-${childSession}`).click()
check("filter: the child's session keeps the lead lineage", await card(LEAD).isVisible() && await card(CHILD).isVisible())
check("filter: the stray tree is hidden", (await card(STRAY).count()) === 0)
await p.getByTestId(`graph-session-${childSession}`).click()
check("filter: off again, the stray is back", await until(() => card(STRAY).isVisible(), 3000))

// Esc closes; Ctrl+Alt+G opens; Back closes again.
await p.keyboard.press("Escape")
check("Esc closes the graph and drops view=graph", await until(async () => (await p.getByTestId("agent-graph").count()) === 0 && !p.url().includes("view=graph"), 3000), p.url())
await p.keyboard.press("Control+Alt+KeyG")
check("Ctrl+Alt+G opens the graph", await until(() => p.getByTestId("graph-canvas").isVisible(), 3000))
await p.goBack()
check("Back closes the graph", await until(async () => (await p.getByTestId("agent-graph").count()) === 0, 3000), p.url())
await p.goForward()
check("Forward opens it again", await until(() => p.getByTestId("graph-canvas").isVisible(), 3000), p.url())

// Keyboard: the tree has one tab stop; arrows move; Enter opens the focused agent.
await card(LEAD).focus()
await p.keyboard.press("ArrowRight")
check("ArrowRight moves to the first child", await p.evaluate((id) => document.activeElement?.getAttribute("data-node") === id, nodeKey(WORKER)))

// Clicking a node opens its thread and closes the graph.
await card(CHILD).click()
check("click: the child's thread opens", await until(() => new globalThis.URL(p.url()).searchParams.get("p") === CHILD, 5000), p.url())
check("click: the graph closes", (await p.getByTestId("agent-graph").count()) === 0)

// A reload of a graph URL opens the graph.
await p.goto(`${URL}?view=graph`)
check("reload: ?view=graph opens the graph", await until(() => p.getByTestId("graph-canvas").isVisible(), 10_000))

// Screenshots at 1440 and 390, both themes (the current thread is the child, opened above).
if (out) {
  for (const [w, h] of [[1440, 900], [390, 844]]) {
    for (const theme of ["light", "dark"]) {
      const c = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 1 })
      await c.addInitScript((value) => localStorage.setItem("threads-theme", value), theme)
      const q = await c.newPage()
      await q.goto(`${URL}?view=graph`)
      const ready = await until(() => q.getByTestId(w < 768 ? "graph-outline" : "graph-canvas").isVisible(), 10_000)
      if (w < 768) check(`390 ${theme}: the outline is drawn, not the canvas`, ready && (await q.getByTestId("graph-canvas").count()) === 0)
      if (w < 768) check(`390 ${theme}: no horizontal scroll`, await q.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
      await sleep(300)
      await q.screenshot({ path: `${out}/xtrm-1181-gate-${w}-${theme}.png` })
      await c.close()
    }
  }
}

// Phases B-D (PR #538 review item 3): every other edge state, by rewriting pane options on the PRIVATE server
// between phases, with the same four agents (no extra runtimes). Each phase waits for discovery to report the
// new options, then reloads the graph.
const setOpt = (pane, name, value) => tmux("set-option", "-p", "-t", pane, name, value)
const unsetOpt = (pane, name) => tmux("set-option", "-p", "-u", "-t", pane, name)
async function reloadWhen(test) {
  const seen = await until(async () => {
    const now = await (await fetch(`${URL}api/sessions`)).json().catch(() => null)
    return test(Object.fromEntries((now?.sessions ?? []).flatMap((s) => s.agents).map((a) => [a.paneId, a])))
  }, 40_000)
  await p.goto(`${URL}?view=graph`)
  await p.getByTestId("graph-canvas").waitFor({ timeout: 10_000 })
  return seen
}
const state = async (from, to) => edge(from, to).getAttribute("data-edge", { timeout: 3000 }).catch(() => null)

// B: the child names a dispatcher its parent does not hold; the stray's parent pane is gone and its dispatcher
// name is held by two live panes (worker and, now, child).
setOpt(CHILD, "@agent_dispatcher", "someone-else")
setOpt(CHILD, "@agent_holder", "gate-worker")
setOpt(STRAY, "@agent_parent_pane", "%999")
setOpt(STRAY, "@agent_dispatcher", "gate-worker")
check("B: discovery reports the rewritten options", await reloadWhen((a) => a[CHILD]?.dispatcher === "someone-else" && a[STRAY]?.parentPane === "%999"))
check("B: worker -> child is a pane edge with the differs badge", (await state(WORKER, CHILD)) === "pane" && /dispatcher differs/.test(await card(CHILD).innerText()))
const gone = card("ghost:%999")
check("B: the gone parent is a ghost with a gone edge", (await gone.getAttribute("data-ghost").catch(() => null)) === "gone" && (await state("ghost:%999", STRAY)) === "gone")
check("B: the ghost says how many live panes hold the name", /gate-worker held by 2 panes/.test(await gone.innerText().catch(() => "")), await gone.innerText().catch(() => ""))
check("B: no name edge to either holder", (await state(WORKER, STRAY)) === null && (await state(CHILD, STRAY)) === null)
if (out) await p.screenshot({ path: `${out}/xtrm-1181-gate-states-1440-dark.png` })

// C: the stray has no parent pane; one live pane holds its dispatcher name: a dotted, inferred edge.
unsetOpt(STRAY, "@agent_parent_pane")
setOpt(STRAY, "@agent_dispatcher", "gate-lead")
check("C: discovery reports the rewritten options", await reloadWhen((a) => !a[STRAY]?.parentPane && a[STRAY]?.dispatcher === "gate-lead"))
check("C: lead -> stray is a name edge marked inferred", (await state(LEAD, STRAY)) === "name" && /inferred/.test(await card(STRAY).innerText()))
await card(STRAY).hover()
check("C: hover says the link is inferred", /inferred: no live parent pane/.test(await p.getByTestId("graph-evidence").innerText().catch(() => "")))
await p.mouse.move(5, 890)

// D: worker and child name each other as parent: the loop is cut at the lower pane id, which becomes a root.
setOpt(WORKER, "@agent_parent_pane", CHILD)
setOpt(CHILD, "@agent_parent_pane", WORKER)
check("D: discovery reports the loop", await reloadWhen((a) => a[WORKER]?.parentPane === CHILD && a[CHILD]?.parentPane === WORKER))
const low = Number(WORKER.slice(1)) < Number(CHILD.slice(1)) ? WORKER : CHILD
const high = low === WORKER ? CHILD : WORKER
check("D: the loop is cut at the lower pane id, with a cycle badge", (await state(high, low)) === null && (await state(low, high)) !== null && /cycle/.test(await card(low).innerText()))
check("D: the lead no longer has the worker as a child", (await state(LEAD, WORKER)) === null)

// E (PR #538 third review): a close with no scope. Stop the four agent panes on the PRIVATE server, so a fresh
// page resolves no scope; open the graph, close it with Esc, reload, and the graph must stay closed.
for (const pane of [LEAD, WORKER, CHILD, STRAY]) tmux("kill-pane", "-t", pane)
check("E: discovery reports no agent", await until(async () => {
  const now = await (await fetch(`${URL}api/sessions`)).json().catch(() => null)
  return (now?.sessions ?? []).every((s) => !s.agents.length)
}, 40_000))
const e = await ctx.newPage()
e.on("pageerror", (error) => errors.push(String(error)))
await e.goto(`${URL}?view=graph`)
check("E: with no scope, ?view=graph opens the graph", await until(() => e.getByTestId("agent-graph").isVisible(), 10_000))
await e.keyboard.press("Escape")
check("E: Esc with no scope closes the graph and drops view=graph", await until(async () => (await e.getByTestId("agent-graph").count()) === 0 && !e.url().includes("view=graph"), 3000), e.url())
await e.reload()
await sleep(1500)
check("E: after a reload the graph stays closed", (await e.getByTestId("agent-graph").count()) === 0 && !e.url().includes("view=graph"), e.url())
await e.close()

check("no page errors", errors.length === 0, errors.join(" | "))
await browser.close()
console.log(failures ? `graph gate: ${failures} failed` : "graph gate: all checks passed")
process.exit(failures ? 1 : 0)
