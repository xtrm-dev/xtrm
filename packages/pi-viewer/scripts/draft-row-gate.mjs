// Browser gate for the sidebar draft row (XTRM-1168, design note XTRM-1078 §5.3). Run it through
//   GATE_SCRIPT=scripts/draft-row-gate.mjs scripts/launch-gate.sh <own port> [screenshot-dir]
// which owns the private tmux server, the scratch repo and the cleanup. This file drives the page and reads tmux
// with -S on the private socket only.
import { execFileSync } from "node:child_process"
import { mkdirSync } from "node:fs"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright")
const URL = process.env.PI_VIEWER_URL
const SOCK = process.env.GATE_SOCKET
const REPO = process.env.GATE_REPO
if (!URL || !SOCK || !REPO) throw new Error("run through scripts/launch-gate.sh with GATE_SCRIPT=scripts/draft-row-gate.mjs")
const out = process.argv[2]
if (out) mkdirSync(out, { recursive: true })

let failures = 0
const check = (name, ok, detail = "") => {
  if (!ok) failures += 1
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${!ok && detail ? ` -- ${detail}` : ""}`)
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const paneOf = (branch) =>
  execFileSync("tmux", ["-S", SOCK, "list-panes", "-a", "-F", "#{@agent_branch}\t#{pane_id}\t#{session_name}\t#{window_index}"], { encoding: "utf8" })
    .split("\n")
    .map((l) => l.split("\t"))
    .find((f) => f[0] === branch)

const browser = await chromium.launch()

async function page(width, height, theme) {
  const narrow = width < 768
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1, hasTouch: narrow, isMobile: narrow })
  await ctx.addInitScript((t) => {
    if (sessionStorage.getItem("g")) return
    sessionStorage.setItem("g", "1")
    localStorage.setItem("pi-viewer-theme", t)
    localStorage.removeItem("xtrm.viewer.launch.v1")
    localStorage.removeItem("pi-viewer-sidebar")
    localStorage.removeItem("xtrm.console.layout.v1")
  }, theme)
  const p = await ctx.newPage()
  const errors = []
  p.on("pageerror", (e) => errors.push(String(e)))
  await p.goto(URL)
  return { ctx, p, errors }
}
const picker = (p, name) => p.locator(`[data-picker="${name}"] > button`)
const menu = (p, name) => p.locator(`[data-picker-menu="${name}"]`)
async function setField(p, name, label, value) {
  await picker(p, name).click()
  const input = menu(p, name).locator("label", { hasText: label }).locator("input")
  await input.fill(value)
  await input.press("Enter")
}
/** The draft row's level, state, and the data-key of the tree row right before it (null at the top). */
const draftRow = (p) =>
  p.evaluate(() => {
    const row = document.querySelector('[data-testid="draft-row"]')
    if (!row) return null
    let prev = row.previousElementSibling
    while (prev && !prev.matches('[role="treeitem"]')) prev = prev.previousElementSibling
    return { level: Number(row.getAttribute("data-draft-level")), state: row.getAttribute("data-draft-state"), after: prev?.getAttribute("data-key") ?? null }
  })

/** Enter, then: the row spins while xt runs, and the real pane row replaces it. */
async function launchAndWatch(p, tag, name) {
  await setField(p, "Name", "Thread name", name)
  await p.locator("[data-draft-input]").press("Enter")
  let spun = false
  for (let i = 0; i < 40 && !spun; i += 1) {
    spun = (await draftRow(p))?.state === "starting"
    if (!spun) await sleep(100)
  }
  check(`${tag} ${name}: the draft row spins while the launch runs`, spun)
  let pane
  for (let i = 0; i < 240 && !(pane = paneOf(`xt/${name}`)); i += 1) await sleep(500)
  check(`${tag} ${name}: launched on the private server`, !!pane)
  const real = pane ? p.locator(`[role="treeitem"][data-key="p:${pane[1]}"]`) : null
  if (real) await real.waitFor({ timeout: 20_000 }).catch(() => undefined)
  let gone = false
  for (let i = 0; i < 60 && !gone; i += 1) {
    gone = (await draftRow(p)) === null
    if (!gone) await sleep(250)
  }
  check(`${tag} ${name}: the real pane row replaces the draft row`, !!real && (await real.count()) === 1 && gone)
  return pane
}

const shot = async (p, name, tag) => out && (await p.screenshot({ path: `${out}/xtrm-1168-${name}-${tag}.png`, clip: tag.startsWith("390") ? undefined : { x: 0, y: 0, width: 760, height: 520 } }))

// --- 1440 dark: every placement kind, each launched or cancelled ---------------------------------------------
{
  const tag = "1440-dark"
  const { ctx, p, errors } = await page(1440, 900, "dark")
  await p.waitForSelector('[data-testid="sidebar-empty"]')

  // (c) New session: the draft row at the top; launched with pi.
  await p.locator('[data-testid="sessions-header"] [data-plus]').click()
  await p.waitForSelector('[data-testid="new-thread-draft"]')
  let at = await draftRow(p)
  check(`${tag} New session: the draft row is at the top, idle`, !!at && at.level === 1 && at.after === null && at.state === "idle", JSON.stringify(at))
  await setField(p, "Repo", "Other path", REPO)
  await picker(p, "Runtime").click()
  await menu(p, "Runtime").locator('[data-row="pi"]').click()
  await shot(p, "session", tag)
  const c = await launchAndWatch(p, tag, "g1168c")
  const S = c?.[2] ?? ""

  // b: the session row's "+": a new window, the last child of the session.
  const sessionRow = p.locator(`[role="treeitem"][data-key="s:${S}"]`)
  await sessionRow.hover()
  await sessionRow.locator("[data-plus]").click()
  await p.waitForSelector('[data-testid="new-thread-draft"]')
  at = await draftRow(p)
  check(`${tag} New window: the draft row is the last child of ${S}, at level 2`, !!at && at.level === 2 && at.after === `p:${c?.[1]}`, JSON.stringify(at))
  await shot(p, "window", tag)
  // Cancel: the row goes.
  await p.getByLabel("Close the draft").click()
  check(`${tag} cancel removes the draft row`, (await draftRow(p)) === null)

  // a': Add pane beside on the lone agent: right after its row, at its level (its window has no row yet).
  await p.locator(`[role="treeitem"][data-key="p:${c?.[1]}"]`).click({ button: "right" })
  await p.locator('[data-row-menu="pane"] [data-menu-item="add-pane-beside"]').click()
  await p.waitForSelector('[data-testid="new-thread-draft"]')
  at = await draftRow(p)
  check(`${tag} Add pane beside a lone agent: right after it, at level 2`, !!at && at.level === 2 && at.after === `p:${c?.[1]}`, JSON.stringify(at))
  await shot(p, "pane-lone", tag)
  const p2 = await launchAndWatch(p, tag, "g1168p")

  // a: that window now has a row; its "+" puts the draft after its last pane, at level 3.
  const windowRow = p.locator(`[role="treeitem"][data-key^="w:${S}:"]`).first()
  await windowRow.waitFor({ timeout: 15_000 }).catch(() => undefined)
  await windowRow.hover()
  await windowRow.locator("[data-plus]").click()
  await p.waitForSelector('[data-testid="new-thread-draft"]')
  at = await draftRow(p)
  const lastPane = await p.evaluate((key) => {
    const rows = [...document.querySelectorAll('[role="treeitem"]')]
    const w = rows.findIndex((r) => r.getAttribute("data-key") === key)
    let last = null
    for (let i = w + 1; i < rows.length && rows[i].getAttribute("aria-level") === "3"; i += 1) last = rows[i].getAttribute("data-key")
    return last
  }, await windowRow.getAttribute("data-key"))
  check(`${tag} Add pane to a window: after its last pane, at level 3`, !!at && at.level === 3 && at.after === lastPane, JSON.stringify({ at, lastPane }))
  await shot(p, "pane", tag)
  await p.getByLabel("Close the draft").click()

  // (d) with that window selected: the same slot.
  await windowRow.click()
  await p.locator("body").press("Control+Alt+KeyN")
  await p.waitForSelector('[data-testid="new-thread-draft"]')
  at = await draftRow(p)
  check(`${tag} Ctrl+Alt+N with a window selected: after its last pane, at level 3`, !!at && at.level === 3 && at.after === lastPane, JSON.stringify(at))
  await p.getByLabel("Close the draft").click()

  // A failed launch keeps the draft (and its row, idle again); closing it removes the row.
  await p.locator('[data-testid="sessions-header"] [data-plus]').click()
  await p.waitForSelector('[data-testid="new-thread-draft"]')
  await setField(p, "Name", "Thread name", "g1168c")
  await p.locator("[data-draft-input]").press("Enter")
  await p.waitForSelector('[data-launch-card="failed"]', { timeout: 120_000 }).catch(() => undefined)
  at = await draftRow(p)
  check(`${tag} after a failed launch the draft row stays, idle again`, !!at && at.state === "idle", JSON.stringify(at))
  await p.getByLabel("Close the draft").click()
  check(`${tag} closing the failed draft removes the row`, (await draftRow(p)) === null)
  check(`${tag} the second launch landed in the first one's window`, !!p2 && p2[2] === S && p2[3] === c?.[3], JSON.stringify(p2))
  check(`${tag} no page errors`, errors.length === 0, JSON.stringify(errors))
  await ctx.close()
}

// --- 1440 light and 390 both themes: each placement kind's row, nothing launched -----------------------------
for (const [w, h, theme] of [[1440, 900, "light"], [390, 844, "dark"], [390, 844, "light"]]) {
  const tag = `${w}-${theme}`
  const narrow = w < 768
  const { ctx, p, errors } = await page(w, h, theme)
  const S = execFileSync("tmux", ["-S", SOCK, "list-panes", "-a", "-F", "#{session_name}\t#{@agent_branch}"], { encoding: "utf8" }).split("\n").find((l) => l.endsWith("xt/g1168c"))?.split("\t")[0]
  const openDrawer = async () => {
    if (!narrow) return
    if (await p.getByTestId("sidebar-reopen").isVisible().catch(() => false)) await p.getByTestId("sidebar-reopen").click()
    await p.waitForSelector('[role="treeitem"]')
  }
  await openDrawer()
  await p.waitForSelector(`[role="treeitem"][data-key="s:${S}"]`)
  // The three kinds through the row menus, the path a phone has (long press opens the same menu).
  const kinds = [
    ["session", '[data-testid="sessions-header"]', "sessions", "new-session", 1],
    ["window", `[role="treeitem"][data-key="s:${S}"]`, "session", "new-window", 2],
    ["pane", `[role="treeitem"][data-key^="w:${S}:"]`, "window", "add-pane", 3],
  ]
  for (const [kind, trigger, menuKind, item, level] of kinds) {
    await openDrawer()
    await p.locator(trigger).first().click({ button: "right" })
    await p.locator(`[data-row-menu="${menuKind}"] [data-menu-item="${item}"]`).click()
    await p.waitForSelector('[data-testid="new-thread-draft"]')
    await openDrawer()
    const at = await draftRow(p)
    check(`${tag} ${kind}: the draft row shows at level ${level}`, !!at && at.level === level && at.state === "idle", JSON.stringify(at))
    if (narrow || kind === "pane") await shot(p, `${kind}`, tag)
    const fits = await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)
    check(`${tag} ${kind}: the page fits the width`, fits)
    if (narrow) await p.keyboard.press("Escape")
    await p.getByLabel("Close the draft").click().catch(() => undefined)
  }
  check(`${tag} no page errors`, errors.length === 0, JSON.stringify(errors))
  await ctx.close()
}

await browser.close()
console.log(failures ? `${failures} check(s) failed` : "all checks passed")
process.exit(failures ? 1 : 0)
