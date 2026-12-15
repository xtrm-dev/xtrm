// Browser half of the close gate (XTRM-1172). Run it through scripts/close-gate.sh, which owns the private tmux
// server, the scratch repo, the agents and the cleanup. This file drives the page, reads tmux with -S on the
// private socket only, and writes only inside the gate's own worktrees and their pi transcripts.
import { execFileSync, spawn } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { join } from "node:path"

const require = createRequire(import.meta.url)
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright")
const URL = process.env.PI_VIEWER_URL
const SOCK = process.env.GATE_SOCKET
const REPO = process.env.GATE_REPO
const ORIGIN = process.env.GATE_ORIGIN
const AUDIT = process.env.GATE_AUDIT
// The viewer's kept-tree records (XTRM-1179); the preview writes it, the gate reads it.
const KEPT = process.env.GATE_KEPT
if (!URL || !SOCK || !REPO || !ORIGIN || !AUDIT) throw new Error("run through scripts/close-gate.sh")
const out = process.argv[2]
if (out) mkdirSync(out, { recursive: true })

let failures = 0
const check = (name, ok, detail = "") => {
  if (!ok) failures += 1
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${!ok && detail ? ` -- ${detail}` : ""}`)
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const tmux = (...args) => execFileSync("tmux", ["-S", SOCK, ...args], { encoding: "utf8" })
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" })
async function until(test, ms = 15_000) {
  for (let t = 0; t < ms; t += 250) {
    if (await test()) return true
    await sleep(250)
  }
  return test()
}

/** The gate's agents by branch: pane id and worktree. */
function agents() {
  const map = {}
  for (const line of tmux("list-panes", "-a", "-F", "#{@agent_branch}\t#{pane_id}\t#{@agent_worktree}").split("\n")) {
    const [branch, paneId, worktree] = line.split("\t")
    if (branch) map[branch] = { paneId, worktree }
  }
  return map
}
const paneExists = (paneId) => tmux("list-panes", "-a", "-F", "#{pane_id}").split("\n").includes(paneId)
const auditLines = () => (existsSync(AUDIT) ? readFileSync(AUDIT, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [])

const start = agents()
const cla = start["xt/cla"]
const clb = start["xt/clb"]
const clc = start["xt/clc"]
check("fixture: three pi agents with worktrees under the scratch repo", [cla, clb, clc].every((a) => a && a.worktree.startsWith(`${REPO}/.xtrm/worktrees/`)), JSON.stringify(start))
if (!cla || !clb || !clc) process.exit(1)

// Dirty trees: cla gets a modified file and an untracked one; clb a modified, a deleted and an untracked file
// whose name holds a glob character (discard must name it literally).
writeFileSync(join(cla.worktree, "README.md"), "# gate\n\nedited by the close gate\n")
mkdirSync(join(cla.worktree, "notes"), { recursive: true })
writeFileSync(join(cla.worktree, "notes", "new file.txt"), "new\n")
writeFileSync(join(clb.worktree, "README.md"), "# gate\n\nclb edit\n")
unlinkSync(join(clb.worktree, "src", "x.ts"))
writeFileSync(join(clb.worktree, "scratch*.png"), "png\n")
writeFileSync(join(clb.worktree, "keep-star.png"), "not listed\n")
git(clb.worktree, "add", "keep-star.png")
git(clb.worktree, "commit", "-q", "-m", "a committed file the discard must keep")
git(clb.worktree, "push", "-q", "-u", "origin", "xt/clb")
// A path git hides behind an index flag, as the launcher leaves on `.specialists` links: `xt worktree release`
// refuses such a tree, and a discard cannot clear it because the path never appears in git status. keep-star.png
// is tracked and clean, so hiding it adds no change row and changes no content.
git(clb.worktree, "update-index", "--skip-worktree", "--", "keep-star.png")

// Removed in the finally below, whatever fails in between (#534 review). With HOME under the gate's scratch
// (close-gate.sh), the shell trap removes this directory too.
const gateTranscript = { file: null, dir: null }
const browser = await chromium.launch()
try {

async function open(width, height, theme) {
  const narrow = width < 768
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1, hasTouch: narrow, isMobile: narrow })
  await ctx.addInitScript((t) => {
    localStorage.setItem("threads-theme", t)
    localStorage.removeItem("threads-sidebar")
    localStorage.removeItem("xtrm.console.layout.v1")
  }, theme)
  const p = await ctx.newPage()
  const errors = []
  p.on("pageerror", (e) => errors.push(String(e)))
  await p.goto(URL)
  return { ctx, p, errors, narrow, tag: `${width}-${theme}` }
}

/** Opens the agent row's menu (right-click on a desktop, a long press on a phone). */
async function rowMenu(view, paneId) {
  const { p, ctx, narrow } = view
  if (narrow && (await p.getByTestId("sidebar-reopen").count())) await p.getByTestId("sidebar-reopen").click()
  const row = p.locator(`[role="treeitem"][data-key="p:${paneId}"]`)
  await row.waitFor({ timeout: 30_000 })
  await p.waitForTimeout(400)
  await row.scrollIntoViewIfNeeded()
  if (narrow) {
    const box = await row.boundingBox()
    const cdp = await ctx.newCDPSession(p)
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x + 40, y: box.y + box.height / 2 }] })
    await p.waitForTimeout(750)
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
  } else {
    await row.click({ button: "right" })
  }
  const menu = p.locator('[data-row-menu="pane"]')
  await menu.waitFor({ timeout: 5_000 })
  return menu.locator('[data-menu-item="close-thread"]')
}

async function openDialog(view, paneId) {
  const item = await rowMenu(view, paneId)
  await item.click()
  const dialog = view.p.getByTestId("close-dialog")
  await dialog.waitFor({ timeout: 10_000 })
  await view.p.locator("[data-close-changes]").getByText(/file|clean/).first().waitFor({ timeout: 10_000 })
  return dialog
}

/**
 * The dialog of a pane whose close stopped with the tree kept (XTRM-1179): it opens straight into the stopped
 * state, has no Changes or Not pushed section, and needs no git read of the pane's new main-checkout path.
 */
async function openKeptDialog(view, paneId) {
  const item = await rowMenu(view, paneId)
  await item.click()
  const dialog = view.p.getByTestId("close-dialog")
  await dialog.waitFor({ timeout: 10_000 })
  await view.p.locator("[data-close-blockers]").waitFor({ timeout: 10_000 })
  return dialog
}

/** The kept-tree record the preview persisted for a pane, if the file has one. */
function keptRecord(paneId) {
  if (!KEPT || !existsSync(KEPT)) return null
  try {
    return JSON.parse(readFileSync(KEPT, "utf8")).trees?.[paneId] ?? null
  } catch {
    return null
  }
}
/**
 * Optional diagnosis (GATE_HOLDERS=<script>): a poller that records every process whose cwd is inside a tree
 * while a close runs, printed when the close is refused. The gate passes without it.
 */
function watchHolders(worktree) {
  if (!process.env.GATE_HOLDERS) return () => ""
  const child = spawn("python3", [process.env.GATE_HOLDERS, worktree, "20"], { stdio: ["ignore", "pipe", "ignore"] })
  let text = ""
  child.stdout.on("data", (d) => (text += d))
  // "close", not "exit": exit can fire before stdout is drained.
  return () => new Promise((resolve) => (child.stdout.readableEnded ? resolve(text) : child.on("close", () => resolve(text))))
}

const toastText = (p) => p.evaluate(() => document.querySelector('[data-testid="notice"]')?.textContent ?? "")

/**
 * The stopped state (release's `stopped-not-removed`, CORE-2841): "Agent stopped; worktree kept", release's
 * reason verbatim, Retry close, Done and the exact non-forced command; the pane and the tree kept. `clear` runs
 * before Retry (the gate removes what it put in the tree). Retry close releases the tree by path and the pane is
 * then killed. Retry is clicked again while release still finds a holder, at most 10 times.
 */
async function retryStopped(view, agent, label, clear = () => undefined) {
  const { p } = view
  const text = await p.locator("[data-close-blockers]").innerText()
  const command = (await p.locator("[data-close-finish-command]").innerText().catch(() => "")).trim()
  const expected = `git -C ${REPO} worktree remove ${agent.worktree}`
  check(`${label}: stopped reads "Agent stopped; worktree kept" with release's reason verbatim`, /Agent stopped; worktree kept/.test(text) && /stopped-not-removed: agent stopped, tree kept/.test(text), text)
  check(`${label}: stopped still gives the exact non-forced command`, command === expected, `${command} vs ${expected}`)
  check(`${label}: stopped says Retry close also closes the pane's new agent`, /the pane's new agent will be closed too/.test(text) && (await p.locator("[data-close-closes-pane]").getAttribute("data-close-closes-pane")) === "yes", text)
  check(`${label}: stopped keeps the pane and the tree and offers Retry close and Done`, paneExists(agent.paneId) && existsSync(agent.worktree) && (await p.locator("[data-close-retry]").count()) === 1 && (await p.locator("[data-close-done]").count()) === 1 && (await p.locator("[data-close-commit]").count()) === 0)
  const line = auditLines().filter((l) => l.paneId === agent.paneId).at(-1)
  check(`${label}: the stopped close has one "stopped" audit line and no kill-pane`, line?.outcome.status === "stopped" && line.outcome.reason_code === "stopped-not-removed" && !line.argv.includes("kill-pane"), JSON.stringify(line))
  check(`${label}: the stopped record is persisted on disk, keyed by the pane`, keptRecord(agent.paneId)?.worktree === agent.worktree, JSON.stringify(keptRecord(agent.paneId)))
  // XTRM-1179: Done dismisses the dialog; reopening Close thread… must read the stopped state from the server's
  // own persisted record, because the pane now names the main checkout and the ordinary git read refuses it.
  await p.locator("[data-close-done]").click()
  await until(async () => (await p.getByTestId("close-dialog").count()) === 0)
  const again = await openKeptDialog(view, agent.paneId)
  const keptText = await again.locator("[data-close-blockers]").innerText()
  const keptCommand = (await again.locator("[data-close-finish-command]").innerText().catch(() => "")).trim()
  check(
    `${label}: reopening after Done shows the stopped state from the record, without a git read of the main checkout`,
    /Agent stopped; worktree kept/.test(keptText) && keptCommand === expected && (await again.locator("[data-close-retry]").count()) === 1 && (await again.locator("[data-close-changes]").count()) === 0,
    `${keptCommand} vs ${expected}; ${keptText.slice(0, 200)}`,
  )
  await clear()
  const closed = new RegExp(`^Closed .+: removed .*repo-xt-pi-${label}; branch xt/${label} kept`)
  let tries = 0
  while (tries < 10 && (await p.getByTestId("close-dialog").count()) === 1) {
    tries += 1
    const lines = auditLines().length
    await p.locator("[data-close-retry]").click()
    await until(async () => auditLines().length > lines, 60_000)
    await until(async () => closed.test(await toastText(p)) || (await p.getByTestId("close-dialog").count()) === 0, 3_000)
    if ((await p.getByTestId("close-dialog").count()) === 1) await sleep(2_000)
  }
  if (tries > 1) console.log(`info ${label}: Retry close took ${tries} clicks`)
  check(`${label}: Retry close removes the tree and closes the dialog`, (await until(async () => (await p.getByTestId("close-dialog").count()) === 0)) && !existsSync(agent.worktree))
  check(`${label}: Retry close keeps the branch and kills the pane`, git(REPO, "branch", "--list", `xt/${label}`).includes(`xt/${label}`) && (await until(() => !paneExists(agent.paneId))))
  const retry = auditLines().filter((l) => l.paneId === agent.paneId).at(-1)
  check(`${label}: Retry close released by path from the main checkout, then kill-pane`, retry?.cwd === REPO && retry.argv.join(" ").startsWith(`xt worktree release --worktree ${agent.worktree} --confirmed-by pi-viewer:`) && retry.outcome.reason_code === "released" && retry.argv.includes("kill-pane"), JSON.stringify(retry))
  check(`${label}: the released retry spends the persisted record`, keptRecord(agent.paneId) === null, JSON.stringify(keptRecord(agent.paneId)))
  return tries
}

/**
 * Clicks Close thread and waits for the result: "closed" (release removed the tree and the pane was killed) or
 * "stopped" (stopped-not-removed; then closed with Retry close as above). With CORE-2841 a natural close should
 * not stop; the gate counts it if it does.
 */
let naturalStopped = 0
let naturalCloses = 0
async function closeThread(view, agent, label) {
  const { p } = view
  const holders = watchHolders(agent.worktree)
  const closed = new RegExp(`^Closed .+: removed .*repo-xt-pi-${label}; branch xt/${label} kept`)
  naturalCloses += 1
  await p.locator("[data-close-confirm]").click()
  await until(async () => closed.test(await toastText(p)) || (await p.locator("[data-close-stopped]").count()) > 0, 90_000)
  if (await p.locator("[data-close-stopped]").count()) {
    naturalStopped += 1
    const seen = await holders()
    console.log(`info ${label}: release stopped the agent and kept the tree; processes with a cwd in the tree:\n${seen || "  (none seen)"}`)
    await shot(view, `stopped-${label}`)
    await retryStopped(view, agent, label)
    return "stopped"
  }
  return closed.test(await toastText(p)) || (await until(async () => closed.test(await toastText(p)), 5_000)) ? "closed" : "none"
}
const shot = async (view, name) => out && (await view.p.screenshot({ path: `${out}/xtrm-1177-${name}-${view.tag}.png` }))
const notice = async (p, pattern) =>
  until(async () => pattern.test(await p.evaluate(() => document.querySelector('[data-testid="notice"]')?.textContent ?? "")), 60_000)
const disabled = async (locator) => locator.isDisabled()

// --- 1. dirty → commit and push → close (cla), 1440 dark ------------------------------------------------
{
  const view = await open(1440, 900, "dark")
  const { p } = view
  const dialog = await openDialog(view, cla.paneId)
  const glyphs = await p.locator("[data-close-changes] [data-file]").evaluateAll((rows) => rows.map((r) => r.textContent))
  check("cla: Changes lists the modified and the untracked file with their glyphs", glyphs.length === 2 && glyphs.some((t) => t.startsWith("M") && t.includes("README.md")) && glyphs.some((t) => t.startsWith("??") && t.includes("notes/new file.txt")), JSON.stringify(glyphs))
  check("cla: the title counts 2 files", /2 files/.test(await p.locator("[data-close-changes]").innerText()))
  // xt branches from origin's default branch with it as the upstream, so a fresh thread has nothing to push.
  check("cla: Not pushed says nothing is ahead", !/ahead|not on origin/.test(await p.locator("[data-close-pushed]").innerText()), await p.locator("[data-close-pushed]").innerText())
  check("cla: the header has the branch and the worktree path, with the full path as a tooltip", (await dialog.innerText()).includes("xt/cla") && (await p.locator("[data-close-path]").getAttribute("title")) === cla.worktree)
  check("cla: Close thread is off while the tree is dirty, with the reason line", (await disabled(p.locator("[data-close-confirm]"))) && /Close thread · commit and push first/.test(await p.locator("[data-close-reason]").innerText()))
  check("cla: no agent-working note while idle (F7)", (await p.locator("[data-close-note]").count()) === 0)
  await p.locator("[data-close-commit]").click()
  const field = p.locator("[data-close-message]")
  await field.waitFor()
  // The prefill is `<issue>: <name>`; these panes have no @agent_issue, so it is the sidebar's name alone.
  const claName = await p.evaluate(async (paneId) => (await (await fetch("/api/sessions")).json()).sessions.flatMap((s) => s.agents).find((a) => a.paneId === paneId)?.name, cla.paneId)
  check("cla: Commit and push opens the prefilled Commit message field", !!claName && (await field.inputValue()) === claName, `${await field.inputValue()} vs ${claName}`)
  await field.fill("XTRM-1172: close gate commit")
  await shot(view, "F7-commit")
  await p.locator("[data-close-commit]").click()
  check("cla: the commit and push toast follows", await notice(p, /committed and pushed/))
  await p.locator("[data-close-pushed]").getByText(/Up to date/).waitFor({ timeout: 15_000 }).catch(() => undefined)
  check("cla: the tree is clean and the branch is on origin", git(cla.worktree, "status", "--porcelain") === "" && git(ORIGIN, "branch", "--list", "xt/cla").includes("xt/cla"))
  check("cla: the commit carries the message, made by git with hooks (no --no-verify in the argv)", git(cla.worktree, "log", "-1", "--format=%s") === "XTRM-1172: close gate commit\n" && !JSON.stringify(auditLines()).includes("no-verify"))
  check("cla: Close thread is on once clean and pushed", !(await disabled(p.locator("[data-close-confirm]"))))
  const claEnd = await closeThread(view, cla, "cla")
  check("cla: the close ends closed, or stopped and closed with Retry", claEnd !== "none", await p.locator("[data-close-blockers]").innerText().catch(() => ""))
  check("cla: the dialog closes", await until(async () => (await p.getByTestId("close-dialog").count()) === 0))
  check("cla: the worktree is gone; the branch is kept", !existsSync(cla.worktree) && git(REPO, "branch", "--list", "xt/cla").includes("xt/cla"))
  check("cla: the pane is killed after the release", await until(() => !paneExists(cla.paneId)))
  check("cla: the sidebar row is gone", await until(async () => (await p.locator(`[data-key="p:${cla.paneId}"]`).count()) === 0))
  const lines = auditLines().filter((l) => l.route === "/api/worktree-action" && l.paneId === cla.paneId)
  const close = lines[1]
  check("cla: audit lines: commit-push first, then the close, the message never stored", lines[0]?.outcome.reason_code === "commit-push" && (close?.outcome.status === "ok" || close?.outcome.status === "stopped") && !JSON.stringify(lines).includes("close gate commit"), JSON.stringify(lines))
  check("cla: release ran from the main checkout with the confirming actor; kill-pane only after a removing release", close?.cwd === REPO && close.argv.join(" ").startsWith(`xt worktree release --pane ${cla.paneId} --confirmed-by pi-viewer:`) && close.argv.includes("kill-pane") === (claEnd === "closed"), JSON.stringify(close))
  check("1440-dark: no page errors", view.errors.length === 0, view.errors.join(" | "))
  await view.ctx.close()
}

// --- 2. dirty → discard → close (clb), 390 light ----------------------------------------------------------
{
  const view = await open(390, 844, "light")
  const { p } = view
  await openDialog(view, clb.paneId)
  check("390-light: the dialog fits the width", await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
  await shot(view, "dialog")
  const files = await p.locator("[data-close-changes] [data-file]").evaluateAll((rows) => rows.map((r) => r.getAttribute("data-file")))
  check("clb: three changes (M, D, ??)", files.length === 3 && files.includes("README.md") && files.includes("src/x.ts") && files.includes("scratch*.png"), JSON.stringify(files))
  await p.locator("[data-close-discard]").click()
  const confirm = p.getByTestId("discard-confirm")
  await confirm.waitFor()
  const listed = await confirm.locator("[data-file]").evaluateAll((rows) => rows.map((r) => r.getAttribute("data-file")))
  check("clb: the confirmation lists every file and names the count", listed.length === 3 && /Discard 3 changes in .+\?/.test(await confirm.innerText()) && /This cannot be undone\. Commits are kept\./.test(await confirm.innerText()))
  check("clb: the red button says Discard 3 files", (await confirm.locator("[data-discard-confirm]").innerText()).trim() === "Discard 3 files")
  await shot(view, "F8-discard")
  await confirm.locator("[data-discard-confirm]").click()
  check("clb: the discard toast follows", await notice(p, /discarded 3 files/))
  check("clb: the tree is clean; the committed file and the literal-named file's neighbour are kept", git(clb.worktree, "status", "--porcelain") === "" && existsSync(join(clb.worktree, "keep-star.png")) && existsSync(join(clb.worktree, "src", "x.ts")) && !existsSync(join(clb.worktree, "scratch*.png")))
  const discardLine = auditLines().filter((l) => l.paneId === clb.paneId).at(-1)
  check("clb: the discard argv names exactly the listed files", discardLine && discardLine.argv.join(" ").includes("restore --staged --worktree -- README.md src/x.ts") && discardLine.argv.join(" ").includes("clean -f -- scratch*.png") && !discardLine.argv.includes("-d"), JSON.stringify(discardLine?.argv))
  // The bug this gate covers: the discard made the tree clean, and Close thread still refuses it, because git
  // hides a path behind an index flag the Changes list never shows. The dialog names the path and clears the flag.
  check("clb: Close thread is off after the discard, with the hidden-path reason", (await disabled(p.locator("[data-close-confirm]"))) && /clear the paths git hides first/.test(await p.locator("[data-close-reason]").innerText()))
  const hiddenRows = await p.locator("[data-close-hidden] [data-hidden]").evaluateAll((rows) => rows.map((r) => `${r.getAttribute("data-hidden-flag")}:${r.getAttribute("data-hidden")}`))
  check("clb: Hidden by git lists the flagged path with its flag", hiddenRows.length === 1 && hiddenRows[0] === "skip-worktree:keep-star.png", JSON.stringify(hiddenRows))
  await shot(view, "F11-hidden")
  await p.locator("[data-close-unhide]").click()
  check("clb: clearing the flag answers with the count", await notice(p, /cleared 1 hidden path/))
  const unhideLine = auditLines().filter((l) => l.paneId === clb.paneId).at(-1)
  check("clb: the unhide argv clears skip-worktree on exactly that path", unhideLine?.outcome.reason_code === "unhide" && unhideLine.argv.join(" ").includes("update-index --no-skip-worktree -- keep-star.png"), JSON.stringify(unhideLine))
  check("clb: the hidden section is gone and git no longer hides the path", (await until(async () => (await p.locator("[data-close-hidden]").count()) === 0)) && !git(clb.worktree, "ls-files", "-v", "--", "keep-star.png").startsWith("S"))
  await p.locator("[data-close-confirm]").waitFor()
  check("clb: Close thread is on (clean, pushed)", await until(async () => !(await disabled(p.locator("[data-close-confirm]")))))
  const clbEnd = await closeThread(view, clb, "clb")
  check("clb: the close ends closed, or stopped and closed with Retry", clbEnd !== "none", await p.locator("[data-close-blockers]").innerText().catch(() => ""))
  check("clb: the worktree is removed and the branch kept; the pane killed after a removing release", (await until(() => !existsSync(clb.worktree) && !paneExists(clb.paneId))) && git(REPO, "branch", "--list", "xt/clb").includes("xt/clb"))
  check("390-light: no page errors", view.errors.length === 0, view.errors.join(" | "))
  await view.ctx.close()
}

// --- 3. a working agent turns the actions off (clc) ---------------------------------------------------------
// The agent's own pi transcript gets one user record, which opens a turn (session.ts entryEffect: "open"), and
// then an assistant reply, which settles it. No model is called and no key reaches the pane.
const sessionFile = await (async () => {
  let file = null
  await until(async () => {
    const res = await fetch(new globalThis.URL("/api/sessions", URL))
    const body = await res.json()
    file = body.sessions.flatMap((s) => s.agents).find((a) => a.paneId === clc.paneId)?.sessionFile ?? null
    return !!file
  }, 30_000)
  return file
})()
// pi writes its transcript at the first message, so an idle agent has none yet. The gate then makes one in pi's
// session directory for this worktree's own path (unique to the gate) and removes it at the end.
let transcript = sessionFile
if (!transcript) {
  gateTranscript.dir = join(process.env.GATE_HOME || process.env.HOME, ".pi", "agent", "sessions", `--${clc.worktree.replace(/^\//, "").replace(/[/\\:]/g, "-")}--`)
  mkdirSync(gateTranscript.dir, { recursive: true })
  gateTranscript.file = join(gateTranscript.dir, `${new Date().toISOString().replace(/[:.]/g, "-")}_close-gate.jsonl`)
  writeFileSync(gateTranscript.file, `${JSON.stringify({ type: "session", version: 3, id: "close-gate", timestamp: new Date().toISOString(), cwd: clc.worktree })}\n`)
  transcript = gateTranscript.file
  const listed = await until(async () => {
    const body = await (await fetch(new globalThis.URL("/api/sessions", URL))).json()
    return body.sessions.flatMap((x) => x.agents).find((x) => x.paneId === clc.paneId)?.sessionFile === transcript
  }, 30_000)
  check("clc: discovery reads the gate's transcript for the idle agent", listed)
}
check("clc: the agent has a pi transcript the gate can extend", !!transcript && existsSync(transcript), String(transcript))
const record = (message) => appendFileSync(transcript, `${JSON.stringify({ type: "message", id: `gate-${Date.now()}`, parentId: null, timestamp: new Date().toISOString(), message: { ...message, timestamp: Date.now() } })}\n`)
writeFileSync(join(clc.worktree, "wip.txt"), "work in progress\n")

for (const [width, height, theme] of [
  [1440, 900, "light"],
  [390, 844, "dark"],
]) {
  const view = await open(width, height, theme)
  const { p } = view
  await openDialog(view, clc.paneId)
  check(`${view.tag} clc idle: Commit and push and Discard are on`, !(await disabled(p.locator("[data-close-commit]"))) && !(await disabled(p.locator("[data-close-discard]"))))
  record({ role: "user", content: [{ type: "text", text: "close gate: a turn opens" }] })
  check(`${view.tag} clc: the dialog follows the agent into working`, await until(async () => (await p.getByTestId("close-dialog").getAttribute("data-agent-status")) === "working", 20_000))
  check(`${view.tag} clc working: the note row reads as F10`, /Commit and push and Discard are off while the agent works\. Stop it with Esc in the composer\./.test(await p.locator("[data-close-note]").innerText().catch(() => "")))
  check(
    `${view.tag} clc working: Commit and push, Discard and Close thread are off`,
    (await disabled(p.locator("[data-close-commit]"))) && (await disabled(p.locator("[data-close-discard]"))) && (await disabled(p.locator("[data-close-confirm]"))),
  )
  await shot(view, "F10-working")
  // The route refuses too, whatever the page shows.
  const refused = await p.evaluate(async (paneId) => (await fetch("/api/worktree-action", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ paneId, action: "discard", files: ["wip.txt"] }) })).status, clc.paneId)
  check(`${view.tag} clc working: the route refuses a discard with 409`, refused === 409, String(refused))
  await p.keyboard.press("Escape")
  await p.getByTestId("close-dialog").waitFor({ state: "detached", timeout: 5_000 }).catch(() => undefined)
  const item = await rowMenu(view, clc.paneId)
  check(`${view.tag} clc working: the menu's Close thread… is off with "agent is working"`, (await item.getAttribute("data-disabled")) !== null && /agent is working/.test(await item.innerText()))
  await shot(view, "menu-working")
  await p.keyboard.press("Escape")
  record({ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" })
  check(`${view.tag} clc: the turn settles`, await until(async () => {
    const res = await p.evaluate(async () => (await fetch("/api/sessions")).json())
    return res.sessions.flatMap((s) => s.agents).find((a) => a.paneId === clc.paneId)?.status !== "working"
  }, 20_000))
  check(`${view.tag}: no page errors`, view.errors.length === 0, view.errors.join(" | "))
  await view.ctx.close()
}

// --- 4. a release refusal shows its blockers verbatim (clc), 1440 dark ---------------------------------------
{
  unlinkSync(join(clc.worktree, "wip.txt"))
  git(clc.worktree, "push", "-q", "-u", "origin", "xt/clc")
  // A process that holds the tree: release refuses with held-by-process and removes nothing.
  // The operator's tmux.conf can make new-window exit non-zero ("no current client") after it ran: list to check.
  try {
    tmux("new-window", "-d", "-t", "probe", "-n", "holder", "-c", clc.worktree, "sleep 600")
  } catch {
    // checked below
  }
  check("clc: a holder process runs in the tree", tmux("list-windows", "-a", "-F", "#{session_name}:#{window_name}").split("\n").includes("probe:holder"))
  const view = await open(1440, 900, "dark")
  const { p } = view
  await openDialog(view, clc.paneId)
  check("clc: clean and pushed, so Close thread is on", await until(async () => !(await disabled(p.locator("[data-close-confirm]")))))
  await p.locator("[data-close-confirm]").click()
  // The close POST stops the agent's process tree before it answers; under load that outlasts a minute.
  await p.locator("[data-close-blockers]").waitFor({ timeout: 180_000 }).catch(() => undefined)
  const text = await p.locator("[data-close-blockers]").innerText().catch(() => "")
  check("clc: the refusal shows release's blockers verbatim", /Release refused/.test(text) && /held-by-process/.test(text), text)
  check("clc: nothing was removed and the pane stays", existsSync(clc.worktree) && paneExists(clc.paneId))
  check("clc: the dialog stays open on the refusal", (await p.getByTestId("close-dialog").count()) === 1)
  const line = auditLines().filter((l) => l.paneId === clc.paneId).at(-1)
  check("clc: the refusal has an audit line with no kill-pane", line?.outcome.status === "refused" && !line.argv.includes("kill-pane"), JSON.stringify(line))
  await shot(view, "refused")
  // With the holder gone, provoke stopped-not-removed (CORE-2841): a watcher writes an untracked file into the
  // tree as soon as the pane's pid changes, so release's re-check after the stop finds it dirty with the agent
  // already stopped. The dialog must say so and keep the pane; Retry close then removes the tree.
  tmux("kill-window", "-t", "probe:holder")
  await sleep(500)
  const late = join(clc.worktree, "late.txt")
  const before = tmux("display-message", "-p", "-t", clc.paneId, "#{pane_pid}").trim()
  const watcher = spawn(
    "bash",
    ["-c", 'for i in $(seq 1 3000); do p=$(tmux -S "$1" display-message -p -t "$2" "#{pane_pid}" 2>/dev/null); if [ -n "$p" ] && [ "$p" != "$3" ]; then echo late > "$4" && echo wrote; exit 0; fi; sleep 0.01; done; echo timeout', "_", SOCK, clc.paneId, before, late],
    { stdio: ["ignore", "pipe", "ignore"] },
  )
  let watched = ""
  watcher.stdout.on("data", (d) => (watched += d))
  await p.locator("[data-close-confirm]").click()
  await p.locator("[data-close-stopped]").waitFor({ timeout: 180_000 }).catch(() => undefined)
  check("clc: the watcher saw the respawn and wrote into the tree", watched.includes("wrote"), watched)
  check("clc: stopped-not-removed shows the stopped state", (await p.locator("[data-close-stopped]").count()) === 1)
  await shot(view, "stopped-retry")
  const tries = await retryStopped(view, clc, "clc", () => existsSync(late) && unlinkSync(late))
  check("clc: one Retry close removes the tree once the gate's file is gone", tries === 1, String(tries))
  check("1440-dark refusal: no page errors", view.errors.length === 0, view.errors.join(" | "))
  await view.ctx.close()
}

const actionLines = auditLines().filter((l) => l.route === "/api/worktree-action")
const retries = actionLines.filter((l) => l.argv[0] === "xt" && l.argv[3] === "--worktree").length
check("audit: one line per action that ran (commit-push, close, discard, unhide, close, refused, stopped, and each Retry close)", actionLines.length === 7 + retries && retries >= 1, JSON.stringify(actionLines.map((l) => l.outcome.reason_code)))
console.log(`info natural closes stopped: ${naturalStopped} of ${naturalCloses}`)
} finally {
  if (gateTranscript.file && existsSync(gateTranscript.file)) {
    unlinkSync(gateTranscript.file)
    try {
      rmdirSync(gateTranscript.dir)
    } catch {
      // pi wrote its own transcript there too; the directory stays with it
    }
  }
  await browser.close()
}
console.log(failures ? `${failures} check(s) failed` : "all checks passed")
process.exit(failures ? 1 : 0)
