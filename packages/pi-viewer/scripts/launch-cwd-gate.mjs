// Launch-cwd gate (XTRM-1173): a draft whose cwd is a linked worktree of the fixture repo launches, and xt runs in
// the main checkout. Run it on the launch gate's fixture (private tmux server, scratch repo, cleanup):
//
//   GATE_SCRIPT=scripts/launch-cwd-gate.mjs scripts/launch-gate.sh <port> [screenshot-dir]
//
// The linked worktree is made here, inside the scratch repo, as xt/linked; launch-gate.sh removes every worktree
// and xt/* branch of the scratch repo on exit. tmux is read with -S on the private socket only.
import { execFileSync } from "node:child_process"
import { mkdirSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright")
const URL = process.env.PI_VIEWER_URL
const SOCK = process.env.GATE_SOCKET
const REPO = process.env.GATE_REPO
const AUDIT = process.env.GATE_AUDIT
if (!URL || !SOCK || !REPO || !AUDIT) throw new Error("run through scripts/launch-gate.sh with GATE_SCRIPT")
const out = process.argv[2]
if (out) mkdirSync(out, { recursive: true })

let failures = 0
const check = (name, ok, detail = "") => {
  if (!ok) failures += 1
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${!ok && detail ? ` -- ${detail}` : ""}`)
}
const panes = () =>
  execFileSync("tmux", ["-S", SOCK, "list-panes", "-a", "-F", "#{pane_id}\t#{@agent_worktree}\t#{@agent_branch}"], { encoding: "utf8" })
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [paneId, worktree, branch] = line.split("\t")
      return { paneId, worktree, branch }
    })
const auditLines = () => readFileSync(AUDIT, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))

// The fixture: a linked worktree of the scratch repo, as the preview's own checkout is on the operator's host.
const LINKED = `${REPO}/.xtrm/worktrees/linked`
execFileSync("git", ["-C", REPO, "worktree", "add", "-q", "-b", "xt/linked", LINKED], { stdio: "inherit" })
check("fixture: the linked worktree is registered by git", execFileSync("git", ["-C", REPO, "worktree", "list"], { encoding: "utf8" }).includes(LINKED))

// A remembered repo that is no longer a git repository: it stays listed, with its reason (#533 review).
const PLAIN = REPO.replace(/\/repo$/, "")

const browser = await chromium.launch()
const picker = (p, name) => p.locator(`[data-picker="${name}"] > button`)
const menu = (p, name) => p.locator(`[data-picker-menu="${name}"]`)

for (const [width, height, theme] of [
  [1440, 900, "dark"],
  [390, 844, "light"],
]) {
  const tag = `${width}-${theme}`
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1, hasTouch: width < 768, isMobile: width < 768 })
  // A remembered repo from before the fix: the linked worktree is the last repo the operator launched from.
  await ctx.addInitScript(
    ([t, linked, plain]) => {
      if (sessionStorage.getItem("g")) return
      sessionStorage.setItem("g", "1")
      localStorage.setItem("pi-viewer-theme", t)
      localStorage.setItem("xtrm.viewer.launch.v1", JSON.stringify({ repos: [linked, plain], models: [], runtime: "pi", role: "", model: "" }))
    },
    [theme, LINKED, PLAIN],
  )
  const p = await ctx.newPage()
  const errors = []
  p.on("pageerror", (e) => errors.push(String(e)))
  await p.goto(URL)
  // On a phone the sidebar is a closed drawer, so the page is ready when the shortcut opens the draft.
  for (let i = 0; i < 40 && !(await p.getByTestId("new-thread-draft").count()); i += 1) {
    await p.keyboard.press("Control+Alt+KeyN")
    await p.waitForTimeout(250)
  }
  await p.waitForSelector('[data-testid="new-thread-draft"]')

  // The draft starts from the remembered linked worktree and moves to its main checkout.
  await picker(p, "Repo").click()
  const repoMenu = menu(p, "Repo")
  await repoMenu.locator(`[data-row="${REPO}"]`).waitFor({ timeout: 5_000 }).catch(() => undefined)
  const rows = await repoMenu.locator("[data-row]").evaluateAll((els) => els.map((el) => ({ id: el.getAttribute("data-row"), selected: el.getAttribute("aria-checked") ?? el.getAttribute("aria-selected") ?? el.getAttribute("data-selected") })))
  const ids = rows.map((r) => r.id).filter((id) => id.startsWith("/"))
  check(`[${tag}] the repo picker lists main checkouts only: the linked worktree reads as ${REPO}`, ids.includes(REPO) && !ids.some((id) => id.includes("/.xtrm/worktrees/")), JSON.stringify(rows))
  const plainRow = repoMenu.locator(`[data-row="${PLAIN}"]`)
  await plainRow.waitFor({ timeout: 5_000 }).catch(() => undefined)
  check(`[${tag}] a remembered non-git path stays listed with its reason`, (await plainRow.count()) === 1 && /not inside a git repository/.test(await plainRow.innerText()), (await plainRow.count()) ? await plainRow.innerText() : "missing")
  if (out) await p.screenshot({ path: `${out}/xtrm-1173-repo-picker-${tag}.png` })
  await p.keyboard.press("Escape")

  if (width === 1440) {
    // Through the page: Other path… names the linked worktree, the draft moves to the main checkout, the launch runs.
    const input = await (async () => {
      await picker(p, "Repo").click()
      return menu(p, "Repo").locator("label", { hasText: "Other path" }).locator("input")
    })()
    await input.fill(LINKED)
    await input.press("Enter")
    await p.waitForTimeout(800)
    await picker(p, "Name").click()
    const name = menu(p, "Name").locator("label", { hasText: "Thread name" }).locator("input")
    await name.fill("g1173a")
    await name.press("Enter")
    await p.locator("[data-draft-input]").press("Enter")
    await p.waitForSelector('[data-testid="notice"], [data-launch-card="failed"]', { timeout: 120_000 })
    const failed = (await p.locator('[data-launch-card="failed"]').count()) ? await p.locator('[data-launch-card="failed"]').innerText() : ""
    check("a draft whose cwd was a linked worktree launches (no nested-worktree refusal)", failed === "", failed)
    const a = panes().find((pane) => pane.branch === "xt/g1173a")
    check("the agent pane exists with a sibling worktree of the main checkout", !!a && a.worktree.startsWith(`${REPO}/.xtrm/worktrees/`) && a.worktree !== LINKED, JSON.stringify(panes()))
    const lastA = auditLines().filter((l) => l.route === "/api/launch").at(-1)
    check("the audit line records the cwd xt ran in: the main checkout", lastA?.cwd === REPO, JSON.stringify(lastA))
    if (out) await p.screenshot({ path: `${out}/xtrm-1173-launched-${tag}.png` })

    // The route itself, with the linked worktree as the request cwd (a client that did not move it).
    const answer = await p.evaluate(async (cwd) => {
      const res = await fetch("/api/launch", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runtime: "pi", cwd, name: "g1173b", placement: { kind: "session" } }) })
      return { status: res.status, body: await res.json() }
    }, LINKED)
    check("POST /api/launch with a linked-worktree cwd succeeds", answer.status === 200 && answer.body.status === "ok", JSON.stringify(answer))
    const b = panes().find((pane) => pane.branch === "xt/g1173b")
    check("that launch created its agent pane", !!b && b.worktree.startsWith(`${REPO}/.xtrm/worktrees/`) && b.worktree !== LINKED, JSON.stringify(panes()))
    const lastB = auditLines().filter((l) => l.route === "/api/launch").at(-1)
    check("its audit line has cwd = main checkout and requestedCwd = the linked worktree", lastB?.cwd === REPO && lastB?.requestedCwd === LINKED, JSON.stringify(lastB))
  }
  check(`[${tag}] no page errors`, errors.length === 0, errors.join(" | "))
  await ctx.close()
}

await browser.close()
console.log(failures ? `${failures} check(s) failed` : "launch-cwd gate passed")
process.exit(failures ? 1 : 0)
