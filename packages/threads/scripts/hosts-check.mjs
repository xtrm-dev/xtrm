// Browser gate for two connected hosts: two private tmux servers that both call their session
// "same" and their first pane "%0" (XTRM-1140, XTRM-1143 groundwork).
//
//   node scripts/hosts-check.mjs [screenshot-dir]
//
// The gate builds its own fixtures (a `pi`-named pause process per pane, a transcript per pane),
// serves the production entry (server/serve.ts) on a free port, and clicks nothing that writes.
// Exit 0 = every check passed. Nothing here touches the shared servers at :5199 or :5201.
import { spawn, spawnSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createRequire } from "node:module"
import { setTimeout as sleep } from "node:timers/promises"

const require = createRequire(import.meta.url)
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright")
const SHOTS = process.argv[2] || join(tmpdir(), "threads-hosts-check")
mkdirSync(SHOTS, { recursive: true })
const results = []
const check = (name, ok, detail = "") => {
  results.push({ name, ok, detail })
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? " — " + detail : ""}`)
}

const root = mkdtempSync(join(tmpdir(), "threads-hosts-"))
const sockets = [join(root, "a.sock"), join(root, "b.sock")]
const panes = [join(root, "pane-a"), join(root, "pane-b")]
const sleepBin = join(root, "pi")

/** The session directory name pi derives from a cwd (server/discover.ts, server/specialists.ts). */
function sessionsDir(cwd) {
  return `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`
}

function transcript(pane, peer) {
  const dir = join(root, "home", ".pi", "agent", "sessions", sessionsDir(pane))
  mkdirSync(dir, { recursive: true })
  const rows = [
    { type: "session", id: `s-${peer}`, version: 3, timestamp: "2025-01-01T00:00:00Z", cwd: pane },
    { type: "session_info", id: "si", parentId: null, timestamp: "2025-01-01T00:00:01Z", name: peer },
    { type: "message", id: "u1", parentId: null, timestamp: "2025-01-01T00:00:02Z", message: { role: "user", content: [{ type: "text", text: `${peer} question` }], timestamp: 1735689602000 } },
    { type: "message", id: "a1", parentId: "u1", timestamp: "2025-01-01T00:00:03Z", message: { role: "assistant", content: [{ type: "text", text: `${peer} answer` }], stopReason: "stop", timestamp: 1735689603000 } },
    // A tool call with its result, so the thread renders one activity row that fetches its own
    // detail: that request is the one that must carry the epoch (XTRM-1140 review round 3).
    { type: "message", id: "c1", parentId: "a1", timestamp: "2025-01-01T00:00:04Z", message: { role: "assistant", content: [{ type: "toolCall", id: `call-${peer}`, name: "bash", arguments: { command: "echo hello" } }], stopReason: "toolUse", timestamp: 1735689604000 } },
    { type: "message", id: "r1", parentId: "c1", timestamp: "2025-01-01T00:00:05Z", message: { role: "toolResult", toolCallId: `call-${peer}`, toolName: "bash", content: [{ type: "text", text: "hello" }], isError: false, timestamp: 1735689605000 } },
  ]
  const file = join(dir, `${peer}.jsonl`)
  writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`)
}

function freePort() {
  return new Promise((resolve) => {
    const probe = createServer()
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address()
      const port = typeof address === "object" && address ? address.port : 0
      probe.close(() => resolve(port))
    })
  })
}

const cleanup = []
function at(name, args) {
  const result = spawnSync(name, args, { encoding: "utf8" })
  if (result.status !== 0) throw new Error(`${name} ${args.join(" ")}: ${result.stderr}`)
  return result.stdout
}

// `isPiProcess` names the pane's agent by process name, so the fixture is a copy called `pi`.
copyFileSync("/bin/sleep", sleepBin)
for (const [index, socket] of sockets.entries()) {
  mkdirSync(panes[index], { recursive: true })
  transcript(panes[index], `peer-${"ab"[index]}`)
  at("tmux", ["-S", socket, "-f", "/dev/null", "new-session", "-d", "-s", "same", "-c", panes[index], `${sleepBin} 600`])
  cleanup.push(() => spawnSync("tmux", ["-S", socket, "kill-server"]))
}

const port = await freePort()
const viewer = spawn(process.execPath, [new URL("../server/serve.ts", import.meta.url).pathname], {
  env: {
    ...process.env,
    HOME: join(root, "home"),
    PORT: String(port),
    HOST: "127.0.0.1",
    PI_VIEWER_TMUX_SOCKET: sockets[0],
    PI_VIEWER_TMUX_SOCKETS: JSON.stringify(sockets),
    PI_VIEWER_HOST_ID: "check-host",
    DISCOVERY_INTERVAL_MS: "2000",
  },
  stdio: ["ignore", "pipe", "pipe"],
})
cleanup.push(() => viewer.kill("SIGTERM"))
const log = []
viewer.stdout.on("data", (chunk) => log.push(chunk.toString()))
viewer.stderr.on("data", (chunk) => log.push(chunk.toString()))
const base = `http://127.0.0.1:${port}/`
for (let attempt = 0; attempt < 100; attempt++) {
  if (log.join("").includes("READY")) break
  await sleep(100)
}
if (!log.join("").includes("READY")) {
  console.error(log.join(""))
  process.exit(2)
}

const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {})
cleanup.push(() => browser.close())
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
const page = await context.newPage()
const errors = []
const api = []
page.on("request", (request) => {
  const url = request.url()
  if (url.includes("/api/")) api.push(url.replace(/^https?:\/\/[^/]+/, ""))
})
page.on("console", (message) => {
  if (["error", "warning"].includes(message.type())) errors.push(message.text().slice(0, 200))
})
page.on("pageerror", (error) => errors.push(`pageerror ${error.message}`))
page.setDefaultTimeout(60000)

try {
  await page.goto(base, { waitUntil: "domcontentloaded" })
  await page.waitForSelector('[data-testid="top-bar"]')
  await page.waitForSelector('[role=treeitem]', { state: "attached" })
  await sleep(2500)

  const rows = () => page.evaluate(() => [...document.querySelectorAll("[role=treeitem]")].map((row) => ({
    key: row.getAttribute("data-key"),
    label: row.getAttribute("aria-label") ?? row.textContent?.trim() ?? "",
    href: row.getAttribute("data-href") ?? null,
  })))
  const first = await rows()
  const same = first.filter((row) => /same/.test(row.key ?? "") || /same/.test(row.label))
  check("both servers appear as their own session rows", same.length === 2, JSON.stringify(first.map((row) => row.key)))
  check("the two sessions carry different keys", new Set(same.map((row) => row.key)).size === same.length)

  // Each server's pane row resolves to its own transcript, under its own scope.
  async function openPane(needle) {
    const clicked = await page.evaluate((wanted) => {
      const row = [...document.querySelectorAll("[role=treeitem]")].find((candidate) => (candidate.textContent ?? "").includes(wanted))
      if (!row) return null
      row.scrollIntoView()
      row.click()
      return row.getAttribute("data-key")
    }, needle)
    await sleep(2500)
    const body = await page.evaluate(() => document.body.innerText)
    return { clicked, body, search: await page.evaluate(() => location.search) }
  }

  const a = await openPane("pane-a")
  check("the primary server's pane row exists", a.clicked !== null, String(a.clicked))
  check("peer-a's row shows peer-a's transcript", a.body.includes("peer-a answer") && !a.body.includes("peer-b answer"))
  // The local server stays implicit: a link on it needs no host, and a legacy link finds it.
  check("the local server's scope carries no host or socket", !/[?&][ht]=/.test(a.search), a.search)

  const b = await openPane("pane-b")
  check("the second server's pane row exists", b.clicked !== null, String(b.clicked))
  check("peer-b's row shows peer-b's transcript", b.body.includes("peer-b answer") && !b.body.includes("peer-a answer"))
  check("the second server's scope names its host and socket", /[?&]h=/.test(b.search) && /[?&]t=/.test(b.search), b.search)
  check("the two servers select different rows", a.clicked !== b.clicked, `${a.clicked} vs ${b.clicked}`)

  // Reload on the qualified link: it stays on the second server instead of resolving to the first.
  await page.reload({ waitUntil: "domcontentloaded" })
  await sleep(2500)
  check("a reload keeps the second server's thread", (await page.evaluate(() => document.body.innerText)).includes("peer-b answer"))

  // A legacy link without host or socket must not land on the second server.
  await page.goto(`${base}?s=same`, { waitUntil: "domcontentloaded" })
  await page.waitForSelector('[role=treeitem]', { state: "attached" })
  await sleep(2500)
  const legacy = await page.evaluate(() => document.body.innerText)
  check("a legacy link stays on the primary server", legacy.includes("peer-a answer") && !legacy.includes("peer-b answer"), await page.evaluate(() => location.search))

  // Read state is per identity, not per pane id: both servers hand out %0, and the viewer keeps
  // one position per (host, socket) so a position on one host never marks the other host read.
  const marked = await page.evaluate(() => Object.keys(window.localStorage).filter((key) => key.startsWith("xtrm-viewer:last-seen:")))
  check("read state is kept under one key per server, not per pane id", marked.length >= 2, JSON.stringify(marked))
  check("the two servers' read-state keys differ", new Set(marked).size === marked.length)

  // A tmux restart keeps the socket, so it keeps the identity and the position the browser holds.
  // Watch the *other* server while the primary restarts: its thread must not move or reset.
  await page.goto(`${base}${b.search}`, { waitUntil: "domcontentloaded" })
  await sleep(2500)
  at("tmux", ["-S", sockets[0], "kill-server"])
  at("tmux", ["-S", sockets[0], "-f", "/dev/null", "new-session", "-d", "-s", "same", "-c", panes[0], `${sleepBin} 600`])
  await sleep(3000)
  const restarted = await page.evaluate(() => Object.keys(window.localStorage).filter((key) => key.startsWith("xtrm-viewer:last-seen:")))
  const stillB = (await page.evaluate(() => document.body.innerText)).includes("peer-b answer")
  check("the second server's thread survives the primary's restart", stillB)

  // Open the restarted pane: it is a new instance, so the viewer writes a new position key
  // (same host and socket, new generation) instead of reusing the dead pane's one.
  await page.goto(`${base}?s=same`, { waitUntil: "domcontentloaded" })
  await page.waitForSelector('[role=treeitem]', { state: "attached" })
  await sleep(3000)
  const afterRestart = await page.evaluate(() => Object.keys(window.localStorage).filter((key) => key.startsWith("xtrm-viewer:last-seen:")))
  const restartedPane = afterRestart.filter((key) => !restarted.includes(key))
  check("a restarted pane writes its own read position instead of inheriting the dead pane's", restartedPane.length > 0, JSON.stringify({ restarted, afterRestart }))
  // A request that targets one pane's own data pins the epoch. The server can only refuse a pane
  // that a restart replaced when the browser sends the generation it was looking at, so an event or
  // activation request that names a host and a socket without one is the bug this check exists for
  // (XTRM-1140 review round 3). The stream is socket-scoped on purpose: it is how the client learns
  // that the generation changed, so pinning it would hide the restart instead of reporting it.
  // The epoch has to reach the guarded routes, so the gate asks them itself rather than hoping a fixture
  // produces an event request: the socket alone (the round-1 bug) must be refused, the live generation must
  // not be (XTRM-1140 review rounds 3 and 7).
  const inventory = await (await fetch(`${base}api/sessions`)).json()
  const primary = inventory.sessions.find((entry) => entry.name === "same" && !entry.host) ?? inventory.sessions[0]
  const ask = async (generation) =>
    (
      await fetch(
        `${base}api/event?${new URLSearchParams({ h: "check-host", t: primary.serverId, s: primary.name, w: "0", p: "%0", paneId: "%0", seq: "0", ...(generation ? { generation } : {}) })}`,
      )
    ).status
  const socketAsEpoch = await ask(primary.serverId)
  const liveEpoch = await ask(primary.generation)
  check(
    "the guarded routes refuse the socket where the epoch belongs and accept the live epoch",
    primary.generation !== undefined && socketAsEpoch === 409 && (liveEpoch === 200 || liveEpoch === 404),
    JSON.stringify({ socketAsEpoch, liveEpoch, generation: primary.generation }),
  )
  // A configured peer whose server is down is a state the operator can see, not an absence of agents
  // (XTRM-1140 review round 7). This server is started with one socket that was never created.
  const dead = `http://127.0.0.1:${await freePort()}/`
  const deadServer = spawn(process.execPath, [new URL("../server/serve.ts", import.meta.url).pathname], {
    env: {
      ...process.env,
      PORT: new URL(dead).port,
      HOST: "127.0.0.1",
      PI_VIEWER_TMUX_SOCKET: sockets[0],
      PI_VIEWER_TMUX_SOCKETS: JSON.stringify([sockets[0], join(root, "gone.sock")]),
      PI_VIEWER_HOST_ID: "check-host",
      DISCOVERY_INTERVAL_MS: "2000",
    },
    stdio: ["ignore", "pipe", "pipe"],
  })
  cleanup.push(() => deadServer.kill("SIGTERM"))
  const deadLog = []
  deadServer.stdout.on("data", (chunk) => deadLog.push(chunk.toString()))
  deadServer.stderr.on("data", (chunk) => deadLog.push(chunk.toString()))
  for (let attempt = 0; attempt < 100; attempt++) {
    if (deadLog.join("").includes("READY")) break
    await sleep(100)
  }
  // Health reports the last discovery, so ask for a picture first and then wait for the pass to finish.
  await fetch(`${dead}api/sessions`).catch(() => undefined)
  const deadKey = join(root, "gone.sock")
  let deadHealth = {}
  for (let attempt = 0; attempt < 60; attempt++) {
    deadHealth = await (await fetch(`${dead}api/health`)).json()
    if (deadHealth.sockets?.failed?.[deadKey]) break
    await sleep(500)
  }
  check(
    "a configured socket that does not answer is reported in health and in the log",
    deadHealth.sockets?.configured === 2 && Boolean(deadHealth.sockets?.failed?.[deadKey]) && deadLog.join("").includes(`socket ${deadKey} did not answer`),
    JSON.stringify({ sockets: deadHealth.sockets, logged: deadLog.join("").includes("did not answer") }),
  )
  await page.screenshot({ path: join(SHOTS, "hosts-both.png"), fullPage: true })
  check("no console errors", errors.length === 0, errors.slice(0, 3).join(" | "))

  // The stream is the only transport once `/api/host` says so, so a blocked stream must not leave an
  // empty sidebar with dead controls and no explanation (XTRM-1140 review round 4). Block it at the
  // browser, wait out the fallback, and require the polls to fill the sidebar and the banner to say why.
  const blocked = await context.newPage()
  const blockedErrors = []
  blocked.on("pageerror", (error) => blockedErrors.push(String(error)))
  await blocked.route("**/api/stream*", (route) => route.abort())
  await blocked.goto(base, { waitUntil: "load" })
  const notice = await blocked.waitForSelector("[data-testid=transport-notice]:has-text('Live updates are unavailable')", { timeout: 40_000 }).catch(() => null)
  const noticeText = notice ? (await notice.textContent()) ?? "" : ""
  check("a blocked stream falls back to polling and says why", /Live updates are unavailable/.test(noticeText), noticeText.slice(0, 80))
  // The fallback starts a discovery poll: give it one interval plus the render.
  await sleep(5_000)
  const rowsAfter = await blocked.$$eval("[role=treeitem]", (nodes) => nodes.length)
  check("the polls fill the sidebar while the stream is blocked", rowsAfter > 0, JSON.stringify({ rows: rowsAfter }))
  await blocked.screenshot({ path: join(SHOTS, "hosts-stream-blocked.png"), fullPage: true })
  check("a blocked stream raises no page error", blockedErrors.length === 0, blockedErrors.slice(0, 2).join(" | "))
  await blocked.close()
} finally {
  for (const step of cleanup.reverse()) {
    try { await step() } catch {}
  }
}

const failed = results.filter((result) => !result.ok)
console.log(`\n${results.length - failed.length}/${results.length} checks passed; screenshots in ${SHOTS}`)
process.exit(failed.length ? 1 : 0)
