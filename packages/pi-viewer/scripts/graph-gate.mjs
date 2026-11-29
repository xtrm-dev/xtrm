// Browser half of the agent graph gate (XTRM-1181). Run it through scripts/graph-gate.sh, which owns the
// private tmux server, the scratch repo and HOME, the agents and the cleanup; this file only reads tmux
// (with -S on the private socket) and drives the page.
import { execFileSync } from "node:child_process"
import { mkdirSync } from "node:fs"
import { createRequire } from "node:module"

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
check("parentPanes names the shell pane from the same list-panes rows", payload?.parentPanes?.[SHELL]?.session === "probe", JSON.stringify(payload?.parentPanes ?? null))

const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {})
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
await ctx.addInitScript(() => localStorage.setItem("pi-viewer-theme", "dark"))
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

const edge = (from, to) => p.locator(`path[data-from="${from}"][data-to="${to}"]`)
check("edge lead -> worker is drawn and agrees", (await edge(LEAD, WORKER).getAttribute("data-edge").catch(() => null)) === "agree")
check("edge worker -> child (across sessions) is drawn and agrees", (await edge(WORKER, CHILD).getAttribute("data-edge").catch(() => null)) === "agree")
check("edge shell ghost -> stray is drawn as shell", (await edge(`ghost:${SHELL}`, STRAY).getAttribute("data-edge").catch(() => null)) === "shell")
check("the shell parent is a ghost card", await p.locator(`[data-node="ghost:${SHELL}"][data-ghost="shell"]`).isVisible())
check("exactly three edges", (await p.locator("path[data-edge]").count()) === 3, String(await p.locator("path[data-edge]").count()))
check("no agent is listed as unlinked", (await p.getByTestId("graph-unlinked").count()) === 0)
check("tree semantics: worker is level 2, child level 3", (await p.locator(`[data-node="${WORKER}"]`).getAttribute("aria-level")) === "2" && (await p.locator(`[data-node="${CHILD}"]`).getAttribute("aria-level")) === "3")

// Hover shows the evidence: both options and that they agree.
await p.locator(`[data-node="${WORKER}"]`).hover()
const tip = p.getByTestId("graph-evidence")
check("hover: the evidence names the live parent pane and the matching holder", (await until(() => tip.isVisible(), 3000)) && /live pane/.test(await tip.innerText()) && /parent's holder/.test(await tip.innerText()), await tip.innerText().catch(() => ""))
if (out) await p.screenshot({ path: `${out}/xtrm-1181-gate-hover-1440-dark.png` })
await p.mouse.move(5, 890)

// Session filter: the child's session keeps the whole lead lineage and hides the stray tree.
const childSession = sessionOf(CHILD)
await p.getByTestId(`graph-session-${childSession}`).click()
check("filter: the child's session keeps the lead lineage", await p.locator(`[data-node="${LEAD}"]`).isVisible() && await p.locator(`[data-node="${CHILD}"]`).isVisible())
check("filter: the stray tree is hidden", (await p.locator(`[data-node="${STRAY}"]`).count()) === 0)
await p.getByTestId(`graph-session-${childSession}`).click()
check("filter: off again, the stray is back", await until(() => p.locator(`[data-node="${STRAY}"]`).isVisible(), 3000))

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
await p.locator(`[data-node="${LEAD}"]`).focus()
await p.keyboard.press("ArrowRight")
check("ArrowRight moves to the first child", await p.evaluate((id) => document.activeElement?.getAttribute("data-node") === id, WORKER))

// Clicking a node opens its thread and closes the graph.
await p.locator(`[data-node="${CHILD}"]`).click()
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
      await c.addInitScript((value) => localStorage.setItem("pi-viewer-theme", value), theme)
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

check("no page errors", errors.length === 0, errors.join(" | "))
await browser.close()
console.log(failures ? `graph gate: ${failures} failed` : "graph gate: all checks passed")
process.exit(failures ? 1 : 0)
