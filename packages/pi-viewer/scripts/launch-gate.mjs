// Browser half of the launch gate (XTRM-1163; window and pane placements XTRM-1165). Run it through scripts/launch-gate.sh, which owns the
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
const FORMAT = "#{session_name}\t#{pane_id}\t#{@agent_worktree}\t#{@agent_branch}\t#{@agent_role}\t#{@agent_issue}\t#{@agent_dispatcher}\t#{@agent_parent_session}\t#{window_id}\t#{window_index}\t#{session_id}"
const panes = () =>
  execFileSync("tmux", ["-S", SOCK, "list-panes", "-a", "-F", FORMAT], { encoding: "utf8" })
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [session, paneId, worktree, branch, role, issue, dispatcher, parent, windowId, windowIndex, sessionId] = line.split("\t")
      return { session, paneId, worktree, branch, role, issue, dispatcher, parent, windowId, windowIndex: Number(windowIndex), sessionId }
    })

/**
 * A tmux command on the private server. The operator's tmux.conf can make tmux exit non-zero with "no current
 * client" after a command that did run (seen for new-window), so the caller checks the result by listing.
 */
const tmuxRun = (args) => {
  try {
    execFileSync("tmux", ["-S", SOCK, ...args], { stdio: ["ignore", "ignore", "pipe"] })
  } catch {
    // checked by the caller
  }
}
const windowNames = () => execFileSync("tmux", ["-S", SOCK, "list-windows", "-a", "-F", "#{session_name}:#{window_name}"], { encoding: "utf8" }).split("\n")
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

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

const shot = async (p, name, tag) => out && (await p.screenshot({ path: `${out}/xtrm-1165-${name}-${tag}.png` }))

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
  await menu(p, "Placement").locator('[data-row="w:probe"]').waitFor({ timeout: 5_000 }).catch(() => undefined)
  const disabled = await menu(p, "Placement").locator('[aria-disabled="true"]').count()
  const listed = await menu(p, "Placement").locator('[data-row^="w:"], [data-row^="p:"]').allInnerTexts()
  check("window and pane placements are listed enabled, a window without an agent included (§3.1)", disabled === 0 && listed.some((t) => t.includes("New window in probe")) && listed.some((t) => t.startsWith("Add pane to")), JSON.stringify({ disabled, listed }))
  await shot(p, "placement", tag)
  await p.keyboard.press("Escape")
  await p.locator("body").click({ position: { x: 1300, y: 60 } })

  await p.locator("[data-draft-command] > button").click()
  check("the Command disclosure carries no CORE-2826 tag", !/CORE-2826/.test(await p.locator("[data-draft-command]").innerText()))
  // A directory outside any git repository is named on the Repo picker and cannot launch (#529 review 1).
  const plain = REPO.replace(/\/repo$/, "")
  await setField(p, "Repo", "Other path", plain)
  await p.waitForFunction(() => /not a git repository/.test(document.querySelector('[data-picker="Repo"] > button')?.textContent ?? ""), null, { timeout: 5_000 }).catch(() => undefined)
  check("a non-git path is named on the Repo picker and the launch button is off", /not a git repository/.test(await picker(p, "Repo").innerText()) && (await p.locator("[data-draft-launch]").isDisabled()))
  await setField(p, "Repo", "Other path", REPO)
  await setField(p, "Name", "Thread name", "g1165c")
  await picker(p, "Runtime").click()
  await menu(p, "Runtime").locator('[data-row="pi"]').click()
  const argv = await p.locator("[data-draft-argv]").innerText()
  check("the Command disclosure shows the argv the route runs", argv === "xt pi g1165c --no-attach --json --new-session", argv)
  await shot(p, "draft", tag)
  await p.locator("[data-draft-input]").press("Enter")
  const starting = await p.locator('[data-launch-card="starting"]').isVisible().catch(() => false)
  await p.waitForSelector('[data-testid="notice"], [data-launch-card="failed"]', { timeout: 120_000 })
  const failedText = (await p.locator('[data-launch-card="failed"]').count()) ? await p.locator('[data-launch-card="failed"]').innerText() : ""
  check("(c) launches a New session", (await p.locator('[data-testid="notice"]').count()) > 0, failedText)
  check("the launch card showed while xt ran", starting || failedText === "", "launch returned before the first read")
  const c = panes().find((pane) => pane.branch === "xt/g1165c")
  check("(c) the pane is on the private server with @agent_worktree and @agent_branch", !!c && c.worktree.startsWith(`${REPO}/.xtrm/worktrees/`), JSON.stringify(panes()))
  check("(c) no inherited issue or role on the pane", !!c && c.role === "" && c.issue === "", JSON.stringify(c))
  check("(c) @agent_parent_session is empty (no fake TMUX)", !!c && c.parent === "", JSON.stringify(c))
  console.log(`info (c) @agent_dispatcher=${JSON.stringify(c?.dispatcher)} (CORE-2831: stamped from an ancestor process; a known limit, not asserted)`)
  const S = c?.session ?? ""

  // The failure card: the same name again, so xt refuses the taken branch (CORE-2828: no outcome object).
  await p.waitForSelector(`[data-key="p:${c?.paneId}"]`, { timeout: 15_000 }).catch(() => undefined)
  await p.locator('[data-testid="sessions-header"] [data-plus]').click()
  await p.waitForSelector('[data-testid="new-thread-draft"]')
  await setField(p, "Name", "Thread name", "g1165c")
  await p.locator("[data-draft-input]").press("Enter")
  await p.waitForSelector('[data-launch-card="failed"]', { timeout: 120_000 }).catch(() => undefined)
  const card = (await p.locator('[data-launch-card="failed"]').count()) ? await p.locator("[data-launch-reason]").innerText() : ""
  check("a taken branch shows the failure card with xt's reason", /exit \d+, no outcome|already exists|reason/i.test(card) && card.length > 0, card)
  check("the fields stay filled after a failure", (await picker(p, "Name").innerText()).includes("g1165c"))
  await shot(p, "failed", tag)
  await p.getByLabel("Close the draft").click()

  /** Launches the open draft under a thread name and returns the new pane, read from tmux. */
  async function launchAs(name, runtime) {
    await setField(p, "Name", "Thread name", name)
    if (runtime) {
      await picker(p, "Runtime").click()
      await menu(p, "Runtime").locator(`[data-row="${runtime}"]`).click()
    }
    const shown = await p.locator("[data-draft-argv]").innerText().catch(() => "")
    // The previous launch's notice must be gone first, or it would read as this launch's result.
    await p.getByTestId("notice").waitFor({ state: "detached", timeout: 10_000 }).catch(() => undefined)
    await p.locator("[data-draft-input]").press("Enter")
    await p.waitForSelector('[data-testid="notice"], [data-launch-card="failed"]', { timeout: 120_000 })
    const failed = (await p.locator('[data-launch-card="failed"]').count()) ? await p.locator("[data-launch-reason]").innerText() : ""
    let pane
    for (let i = 0; i < 20 && !failed && !(pane = panes().find((x) => x.branch === `xt/${name}`)); i += 1) await sleep(500)
    if (pane) await p.waitForSelector(`[data-key="p:${pane.paneId}"]`, { timeout: 15_000 }).catch(() => undefined)
    return { pane, failed, shown }
  }
  // A placed pane's @agent_parent_session is the id of the session it was placed in (xt's launch session,
  // note §3.7), never a value inherited from the viewer; a new session has none.
  const sameIdentity = (x) =>
    !!x && x.worktree.startsWith(`${REPO}/.xtrm/worktrees/`) && x.role === "" && x.issue === "" && (x.parent === "" || x.parent === x.sessionId)

  // b: the session row's hover "+" opens New window in that session; claude launches there.
  const sessionRow = p.locator(`[role="treeitem"][data-key="s:${S}"]`)
  await sessionRow.hover()
  await sessionRow.locator("[data-plus]").click()
  await p.waitForSelector('[data-testid="new-thread-draft"]')
  check("b: the session row + opens New window in that session", (await picker(p, "Placement").innerText()) === `New window in ${S}`, await picker(p, "Placement").innerText())
  await p.locator("[data-draft-command] > button").click()
  const b = await launchAs("g1165b", "claude")
  check("b: the argv names the session", b.shown === `xt claude g1165b --no-attach --json --window --session ${S}`, b.shown)
  check("b: claude starts in a new window of that session", !!b.pane && b.pane.session === S && b.pane.windowId !== c?.windowId, `${b.failed} ${JSON.stringify(panes())}`)
  check("b: @agent_* match the identity doc, nothing inherited", sameIdentity(b.pane), JSON.stringify(b.pane))
  console.log(`info b @agent_parent_session=${JSON.stringify(b.pane?.parent)} (session ${S} is ${b.pane?.sessionId})`)
  await shot(p, "b-window", tag)

  // a': the agent row menu's Add pane beside opens a pane in that pane's window; pi launches there.
  const cRow = p.locator(`[role="treeitem"][data-key="p:${c?.paneId}"]`)
  await cRow.click({ button: "right" })
  await p.waitForSelector('[data-row-menu="pane"]')
  const beside = p.locator('[data-row-menu="pane"] [data-menu-item="add-pane-beside"]')
  check("a': Add pane beside is enabled with no reason", (await beside.getAttribute("data-disabled")) === null && !/CORE-2826/.test(await beside.innerText()))
  await beside.click()
  await p.waitForSelector('[data-testid="new-thread-draft"]')
  check("a': the draft opens on Add pane to that pane's window", (await picker(p, "Placement").innerText()).startsWith(`Add pane to ${S} ›`), await picker(p, "Placement").innerText())
  await p.locator("[data-draft-command] > button").click()
  const a1 = await launchAs("g1165p", "pi")
  check("a': the argv names session:window and the layout", a1.shown === `xt pi g1165p --no-attach --json --pane ${S}:${c?.windowIndex} --layout tiled`, a1.shown)
  check("a': the pane is in the same window as the agent it was added beside", !!a1.pane && a1.pane.windowId === c?.windowId, `${a1.failed} ${JSON.stringify(panes())}`)
  check("a': @agent_* match the identity doc, nothing inherited", sameIdentity(a1.pane), JSON.stringify(a1.pane))

  // a: that window now holds two agents, so it has a row; its hover "+" adds a pane to it.
  const windowRow = p.locator(`[role="treeitem"][data-key="w:${S}:${c?.windowId}"]`)
  await windowRow.waitFor({ timeout: 15_000 }).catch(() => undefined)
  await windowRow.hover()
  await windowRow.locator("[data-plus]").click()
  await p.waitForSelector('[data-testid="new-thread-draft"]')
  check("a: the window row + opens Add pane to that window", (await picker(p, "Placement").innerText()).startsWith(`Add pane to ${S} ›`), await picker(p, "Placement").innerText())
  const a2 = await launchAs("g1165a")
  check("a: the pane lands in that window", !!a2.pane && a2.pane.windowId === c?.windowId, `${a2.failed} ${JSON.stringify(panes())}`)
  check("a: @agent_* match the identity doc, nothing inherited", sameIdentity(a2.pane), JSON.stringify(a2.pane))
  await shot(p, "a-pane", tag)

  // (d) with that window selected: Ctrl+Alt+N opens a pane in it, and codex is listed disabled with its reason.
  await windowRow.click()
  await p.locator("body").press("Control+Alt+KeyN")
  await p.waitForSelector('[data-testid="new-thread-draft"]')
  check("(d) with a window selected opens Add pane to that window", (await picker(p, "Placement").innerText()).startsWith(`Add pane to ${S} ›`), await picker(p, "Placement").innerText())
  await picker(p, "Runtime").click()
  const codexRow = menu(p, "Runtime").locator('[data-row="codex"]')
  check("codex is disabled for a pane placement with its reason (CORE-2829)", (await codexRow.getAttribute("aria-disabled")) === "true" && /CORE-2829/.test(await codexRow.innerText()), await codexRow.innerText())
  await shot(p, "codex-limited", tag)
  await p.keyboard.press("Escape")
  const d = await launchAs("g1165d")
  check("(d) the pane lands in the selected window", !!d.pane && d.pane.windowId === c?.windowId, `${d.failed} ${JSON.stringify(panes())}`)
  check("(d) @agent_* match the identity doc, nothing inherited", sameIdentity(d.pane), JSON.stringify(d.pane))

  // A refused target: the window is gone between choosing it and Enter. The route refuses; nothing starts.
  tmuxRun(["new-window", "-d", "-t", "probe:", "-n", "doomed", "sleep", "3600"])
  check("the gate made a window to remove (probe:doomed)", windowNames().includes("probe:doomed"), JSON.stringify(windowNames()))
  await p.locator('[data-testid="sessions-header"] [data-plus]').click()
  await p.waitForSelector('[data-testid="new-thread-draft"]')
  await picker(p, "Placement").click()
  const doomed = menu(p, "Placement").locator('[data-row^="p:probe:"]', { hasText: "doomed" })
  await doomed.waitFor({ timeout: 5_000 }).catch(() => undefined)
  await doomed.click()
  tmuxRun(["kill-window", "-t", "probe:doomed"])
  check("the gate removed it before Enter", !windowNames().includes("probe:doomed"), JSON.stringify(windowNames()))
  const before = panes().length
  await setField(p, "Name", "Thread name", "g1165gone")
  await p.locator("[data-draft-input]").press("Enter")
  await p.waitForSelector('[data-launch-card="failed"]', { timeout: 30_000 }).catch(() => undefined)
  const goneText = (await p.locator('[data-launch-card="failed"]').count()) ? await p.locator("[data-launch-reason]").innerText() : ""
  check("a gone target shows its reason on the launch card", /window probe:\d+ is gone/.test(goneText), goneText)
  check("a gone target starts nothing", panes().length === before && !panes().some((x) => x.branch === "xt/g1165gone"), JSON.stringify(panes()))
  await shot(p, "refused-gone", tag)

  // xt's own refusal codes (CORE-2826) in plain words. The viewer always names the session, so xt cannot
  // refuse its placements; this one answer is stubbed in the page, never sent to xt.
  await p.route("**/api/launch", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ status: "failed", reason_code: "window_requires_session", summary: "--window requires a tmux session", session: null, paneId: null, worktree: null, branch: null, exit: null, argv: [] }),
    }),
  )
  await p.locator('[data-launch-card="failed"] button', { hasText: "Retry" }).click()
  await p.waitForFunction(() => /window_requires_session/.test(document.querySelector("[data-launch-reason]")?.textContent ?? ""), null, { timeout: 5_000 }).catch(() => undefined)
  const coded = await p.locator('[data-launch-card="failed"]').innerText()
  check("(stubbed answer) an xt refusal code reads in plain words, the code after it", /Launch refused/.test(coded) && /could not find the session/.test(coded) && /window_requires_session/.test(coded), coded)
  await shot(p, "refused-code", tag)
  await p.unroute("**/api/launch")
  await p.getByLabel("Close the draft").click()

  // Read again after the runtimes settled: a pane option stamped late would show here.
  for (const branch of ["xt/g1165c", "xt/g1165b", "xt/g1165p", "xt/g1165a", "xt/g1165d"]) {
    const late = panes().find((pane) => pane.branch === branch)
    check(`${branch}: still no issue or role after the runtime started`, !!late && late.role === "" && late.issue === "", JSON.stringify(late))
  }
  const audit = readFileSync(AUDIT, "utf8").trim().split("\n").map((l) => JSON.parse(l))
  check("one audit line per launch that reached xt (ok, failed, then four ok)", audit.map((a) => a.outcome.status).join(",") === "ok,failed,ok,ok,ok,ok", JSON.stringify(audit.map((a) => a.outcome)))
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
