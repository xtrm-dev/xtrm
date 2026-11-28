// Browser half of the launch gate (XTRM-1163). Run it through scripts/launch-gate.sh, which owns the
// private tmux server, the scratch repo and the cleanup; this file only drives the page and reads tmux
// with -S on the private socket.
import { execFileSync } from "node:child_process"
import { mkdirSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright")
const URL = process.env.PI_VIEWER_URL
const SOCK = process.env.GATE_SOCKET
const REPO = process.env.GATE_REPO
const AUDIT = process.env.GATE_AUDIT
if (!URL || !SOCK || !REPO || !AUDIT) throw new Error("run through scripts/launch-gate.sh")
const out = process.argv[2]
if (out) mkdirSync(out, { recursive: true })

let failures = 0
const check = (name, ok, detail = "") => {
  if (!ok) failures += 1
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${!ok && detail ? ` -- ${detail}` : ""}`)
}
const FORMAT = "#{session_name}\t#{pane_id}\t#{@agent_worktree}\t#{@agent_branch}\t#{@agent_role}\t#{@agent_issue}\t#{@agent_dispatcher}\t#{@agent_parent_session}"
const panes = () =>
  execFileSync("tmux", ["-S", SOCK, "list-panes", "-a", "-F", FORMAT], { encoding: "utf8" })
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [session, paneId, worktree, branch, role, issue, dispatcher, parent] = line.split("\t")
      return { session, paneId, worktree, branch, role, issue, dispatcher, parent }
    })

const browser = await chromium.launch()

async function page(width, height, theme) {
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1, hasTouch: width < 768, isMobile: width < 768 })
  await ctx.addInitScript((t) => {
    if (sessionStorage.getItem("g")) return
    sessionStorage.setItem("g", "1")
    localStorage.setItem("pi-viewer-theme", t)
    localStorage.removeItem("xtrm.viewer.launch.v1")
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

const shot = async (p, name, tag) => out && (await p.screenshot({ path: `${out}/xtrm-1163-${name}-${tag}.png` }))

{
  const tag = "1440-dark"
  const { ctx, p, errors } = await page(1440, 900, "dark")
  await p.waitForSelector('[data-testid="sidebar-empty"]')
  check("no agent on the private server: the sidebar says how to start one", /Start one with New session/.test(await p.getByTestId("sidebar-empty").innerText()))

  // (c): the Sessions header "+".
  await p.locator('[data-testid="sessions-header"] [data-plus]').click()
  await p.waitForSelector('[data-testid="new-thread-draft"]')
  check("(c) the Sessions header + opens the draft with New session", (await picker(p, "Placement").innerText()).includes("New session"))
  check("the draft row shows in the sidebar", await p.getByTestId("draft-row").isVisible())
  await picker(p, "Placement").click()
  const disabled = await menu(p, "Placement").locator('[aria-disabled="true"]').allInnerTexts()
  check("window and pane placements are listed disabled with the CORE-2826 reason", disabled.length >= 2 && disabled.every((t) => /needs CORE-2826/.test(t)), JSON.stringify(disabled))
  await shot(p, "placement", tag)
  await p.keyboard.press("Escape")
  await p.locator("body").click({ position: { x: 1300, y: 60 } })

  await p.locator("[data-draft-command] > button").click()
  // A directory outside any git repository is named on the Repo picker and cannot launch (#529 review 1).
  const plain = REPO.replace(/\/repo$/, "")
  await setField(p, "Repo", "Other path", plain)
  await p.waitForFunction(() => /not a git repository/.test(document.querySelector('[data-picker="Repo"] > button')?.textContent ?? ""), null, { timeout: 5_000 }).catch(() => undefined)
  check("a non-git path is named on the Repo picker and the launch button is off", /not a git repository/.test(await picker(p, "Repo").innerText()) && (await p.locator("[data-draft-launch]").isDisabled()))
  await setField(p, "Repo", "Other path", REPO)
  await setField(p, "Name", "Thread name", "g1163c")
  await picker(p, "Runtime").click()
  await menu(p, "Runtime").locator('[data-row="pi"]').click()
  const argv = await p.locator("[data-draft-argv]").innerText()
  check("the Command disclosure shows the argv the route runs", argv === "xt pi g1163c --no-attach --json --new-session", argv)
  await shot(p, "draft", tag)
  await p.locator("[data-draft-input]").press("Enter")
  const starting = await p.locator('[data-launch-card="starting"]').isVisible().catch(() => false)
  await p.waitForSelector('[data-testid="notice"], [data-launch-card="failed"]', { timeout: 120_000 })
  const failedText = (await p.locator('[data-launch-card="failed"]').count()) ? await p.locator('[data-launch-card="failed"]').innerText() : ""
  check("(c) launches a New session", (await p.locator('[data-testid="notice"]').count()) > 0, failedText)
  check("the launch card showed while xt ran", starting || failedText === "", "launch returned before the first read")
  const c = panes().find((pane) => pane.branch === "xt/g1163c")
  check("(c) the pane is on the private server with @agent_worktree and @agent_branch", !!c && c.worktree.startsWith(`${REPO}/.xtrm/worktrees/`), JSON.stringify(panes()))
  check("(c) no inherited issue or role on the pane", !!c && c.role === "" && c.issue === "", JSON.stringify(c))
  check("(c) @agent_parent_session is empty (no fake TMUX)", !!c && c.parent === "", JSON.stringify(c))
  console.log(`info (c) @agent_dispatcher=${JSON.stringify(c?.dispatcher)} (CORE-2831: stamped from an ancestor process; a known limit, not asserted)`)

  // The failure card: the same name again, so xt refuses the taken branch (CORE-2828: no outcome object).
  await p.waitForSelector(`[data-key^="p:"]`, { timeout: 15_000 }).catch(() => undefined)
  await p.locator('[data-testid="sessions-header"] [data-plus]').click()
  await p.waitForSelector('[data-testid="new-thread-draft"]')
  await setField(p, "Name", "Thread name", "g1163c")
  await p.locator("[data-draft-input]").press("Enter")
  await p.waitForSelector('[data-launch-card="failed"]', { timeout: 120_000 }).catch(() => undefined)
  const card = (await p.locator('[data-launch-card="failed"]').count()) ? await p.locator("[data-launch-reason]").innerText() : ""
  check("a taken branch shows the failure card with xt's reason", /exit \d+, no outcome|already exists|reason/i.test(card) && card.length > 0, card)
  check("the fields stay filled after a failure", (await picker(p, "Name").innerText()).includes("g1163c"))
  await shot(p, "failed", tag)
  await p.getByLabel("Close the draft").click()

  // A window or pane default: (d) with a pane selected opens the pane placement, disabled with its reason.
  const paneRow = p.locator('[role="treeitem"][data-key^="p:"]').first()
  await paneRow.click()
  await p.locator("body").press("Control+Alt+KeyN")
  await p.waitForSelector('[data-testid="new-thread-draft"]')
  check("(d) with a pane selected opens its window's pane placement", (await picker(p, "Placement").innerText()).startsWith("Add pane to"))
  check("that placement is disabled with its reason and the launch button is off", /needs CORE-2826/.test(await p.locator("[data-draft-blocked]").innerText()) && (await p.locator("[data-draft-launch]").isDisabled()))
  await shot(p, "blocked", tag)
  await p.getByLabel("Close the draft").click()

  // The row menu: New window and Add pane are disabled with the CORE-2826 reason.
  const sessionRow = p.locator('[role="treeitem"][data-key^="s:"]').first()
  await sessionRow.click({ button: "right" })
  await p.waitForSelector('[data-row-menu="session"]')
  const item = p.locator('[data-row-menu="session"] [data-menu-item="new-window"]')
  check("the session menu's New window is disabled with the CORE-2826 reason", (await item.getAttribute("data-disabled")) !== null && /needs CORE-2826/.test(await item.innerText()))
  await p.keyboard.press("Escape")
  await p.locator('[data-row-menu="session"]').waitFor({ state: "hidden" })

  // (d) with a session selected: New session.
  await sessionRow.click()
  await p.waitForURL((url) => url.searchParams.has("s") && !url.searchParams.has("p"), { timeout: 5_000 }).catch(() => undefined)
  const title = await p.getByTestId("scope-title").innerText()
  await p.locator("body").press("Control+Alt+KeyN")
  await p.waitForSelector('[data-testid="new-thread-draft"]')
  const placed = await picker(p, "Placement").innerText()
  check("(d) with a session selected opens New session", placed.includes("New session"), `${placed} at ${p.url()}, scope title ${title}`)
  if (!placed.includes("New session")) {
    await picker(p, "Placement").click()
    await menu(p, "Placement").locator('[data-row="session"]').click()
  }
  await setField(p, "Name", "Thread name", "g1163d")
  await p.locator("[data-draft-input]").press("Enter")
  await p.waitForSelector('[data-testid="notice"], [data-launch-card="failed"]', { timeout: 120_000 })
  const d = panes().find((pane) => pane.branch === "xt/g1163d")
  check("(d) launches a New session on the private server", !!d && d.role === "" && d.issue === "", JSON.stringify(panes()))

  // Read again after the runtimes settled: a pane option stamped late would show here.
  for (const branch of ["xt/g1163c", "xt/g1163d"]) {
    const late = panes().find((pane) => pane.branch === branch)
    check(`${branch}: still no issue or role after the runtime started`, !!late && late.role === "" && late.issue === "", JSON.stringify(late))
  }
  const audit = readFileSync(AUDIT, "utf8").trim().split("\n").map((l) => JSON.parse(l))
  check("one audit line per launch attempt (ok, failed, ok)", audit.map((a) => a.outcome.status).join(",") === "ok,failed,ok", JSON.stringify(audit.map((a) => a.outcome)))
  check("no page errors", errors.length === 0, JSON.stringify(errors))
  await ctx.close()
}

// The draft in both themes at both widths (screenshots and layout only; nothing is launched).
for (const [w, h] of [[1440, 900], [390, 844]]) {
  for (const theme of ["light", "dark"]) {
    if (w === 1440 && theme === "dark") continue
    const tag = `${w}-${theme}`
    const { ctx, p, errors } = await page(w, h, theme)
    await p.waitForSelector('[data-testid="top-bar"]')
    if (w < 768) await p.getByTestId("top-bar-new-thread").click()
    else await p.locator('[data-testid="sessions-header"] [data-plus]').click()
    await p.waitForSelector('[data-testid="new-thread-draft"]')
    await p.locator("[data-draft-command] > button").click()
    const fits = await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)
    check(`${tag} the draft fits the width`, fits)
    await shot(p, "draft", tag)
    check(`${tag} no page errors`, errors.length === 0, JSON.stringify(errors))
    await ctx.close()
  }
}

await browser.close()
console.log(failures ? `${failures} check(s) failed` : "all checks passed")
process.exit(failures ? 1 : 0)
