// Prompt-detection latency gate (XTRM-1259 ruling 3, XTRM-1142).
//
//   node scripts/attention-latency-check.mjs [--samples 12] [--agents 1] [--interval 2000]
//
// The gate measures end to end: the pane paints a permission dialog, and the sidebar's own
// `/api/sessions` response reports `attention · permission: Bash`. It builds a private tmux
// server whose panes run a `pi`-named shell, writes a transcript that leaves each agent in an
// open turn (`working`), then for every sample clears the screen, waits a random phase of the
// discovery interval, paints the dialog and polls the API at 40 ms until the agent flips.
//
// The pane stamps the clock just BEFORE it paints, so a sample's latency is an upper bound on
// the true paint-to-sidebar delay. Exit 0 only when p95 <= 2000 ms, max <= 6000 ms and no
// sample was missed. Everything is private: no shared socket, no browser, no writes to the
// repository.
import { spawn, spawnSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"

const args = process.argv.slice(2)
const option = (name, fallback) => {
  const at = args.indexOf(`--${name}`)
  return at >= 0 && args[at + 1] ? args[at + 1] : fallback
}
const SAMPLES = Number(option("samples", "12"))
const AGENTS = Number(option("agents", "1"))
const INTERVAL = Number(option("interval", "2000"))
const LATENCY_P95_MS = 2_000
const LATENCY_MAX_MS = 6_000

const root = mkdtempSync(join(tmpdir(), "threads-attention-"))
const socket = join(root, "attn.sock")
const sleepBin = join(root, "pi")

/** The session directory name pi derives from a cwd (server/discover.ts encodeCwd). */
function sessionsDir(cwd) {
  return `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`
}

/**
 * An open turn: the last record is an assistant tool call with no result, so the agent reads
 * `working · running tools` and stays a permission-prompt candidate (server/session.ts statusOf).
 */
function transcript(cwd, name) {
  const dir = join(root, "home", ".pi", "agent", "sessions", sessionsDir(cwd))
  mkdirSync(dir, { recursive: true })
  const rows = [
    { type: "session", id: `s-${name}`, version: 3, timestamp: new Date().toISOString(), cwd },
    { type: "session_info", id: "si", parentId: null, timestamp: new Date().toISOString(), name },
    {
      type: "message",
      id: "u1",
      parentId: null,
      timestamp: new Date().toISOString(),
      message: { role: "user", content: [{ type: "text", text: `${name} run the build` }], timestamp: Date.now() },
    },
    {
      type: "message",
      id: "a1",
      parentId: "u1",
      timestamp: new Date().toISOString(),
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "c1", name: "Bash", arguments: { command: "npm run build" } }],
        stopReason: "toolUse",
        timestamp: Date.now(),
      },
    },
  ]
  writeFileSync(join(dir, `${name}.jsonl`), `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`)
}

/** The pi permission gate dialog (server/attention.ts piPrompt). */
const DIALOG = [
  "──────────────────────────────────────────────────────",
  "Dangerous Command Detected",
  "  npm run build",
  "  The command writes to the working tree.",
  "",
  "Allow execution?",
  "↑/↓ or j/k: select · y/enter: allow · n/esc: deny",
  "──────────────────────────────────────────────────────",
]

/**
 * The pane fixture: a shell named `pi` that reacts to two trigger files. `clear` wipes the
 * screen, `prompt` stamps the clock and paints the dialog. Polling files keeps the paint time
 * under the harness's control; the pane writes nothing to its transcript.
 */
function paneScript(index) {
  const file = join(root, `pane-${index}.sh`)
  const lines = [
    "#!/bin/sh",
    `CLEAR='${join(root, `clear-${index}`)}'`,
    `PROMPT='${join(root, `prompt-${index}`)}'`,
    `STAMP='${join(root, `stamp-${index}`)}'`,
    `STOP='${join(root, "stop")}'`,
    "printf '\\033[2J\\033[H'",
    "while [ ! -f \"$STOP\" ]; do",
    "  if [ -f \"$CLEAR\" ]; then rm -f \"$CLEAR\"; printf '\\033[2J\\033[H'; fi",
    "  if [ -f \"$PROMPT\" ]; then",
    "    rm -f \"$PROMPT\"",
    "    date +%s%3N > \"$STAMP\"",
    `    printf '%s\\n' ${DIALOG.map((line) => `'${line.replace(/'/g, "'\\''")}'`).join(" ")}`,
    "  fi",
    "  sleep 0.02",
    "done",
  ]
  writeFileSync(file, `${lines.join("\n")}\n`, { mode: 0o755 })
  return file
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
function at(name, argv) {
  const result = spawnSync(name, argv, { encoding: "utf8" })
  if (result.status !== 0) throw new Error(`${name} ${argv.join(" ")}: ${result.stderr}`)
  return result.stdout
}

// `isPiProcess` names a pane's agent by process name, so the fixture shell is called `pi`.
copyFileSync("/bin/sh", sleepBin)
const panes = []
// Registered before the loop: a failure while the panes start must not leave a private server behind.
cleanup.push(() => {
  writeFileSync(join(root, "stop"), "1")
  spawnSync("tmux", ["-S", socket, "kill-server"])
})
for (let index = 0; index < AGENTS; index += 1) {
  const cwd = join(root, `pane-${index}`)
  mkdirSync(cwd, { recursive: true })
  const name = `agent-${index}`
  transcript(cwd, name)
  const script = paneScript(index)
  // One window per agent: the watch clock is the window's activity, so this keeps the fixture as
  // fine-grained as the real sidebar, where an agent normally owns its window.
  if (index === 0) {
    at("tmux", ["-S", socket, "-f", "/dev/null", "new-session", "-d", "-s", "attn", "-c", cwd, `${sleepBin} ${script}`])
  } else {
    at("tmux", ["-S", socket, "-f", "/dev/null", "new-window", "-t", "attn:", "-c", cwd, `${sleepBin} ${script}`])
  }
  panes.push({ index, name, cwd })
}
const port = await freePort()
const viewer = spawn(process.execPath, [new URL("../server/serve.ts", import.meta.url).pathname], {
  env: {
    ...process.env,
    HOME: join(root, "home"),
    PORT: String(port),
    HOST: "127.0.0.1",
    PI_VIEWER_TMUX_SOCKET: socket,
    PI_VIEWER_HOST_ID: "attention-check",
    DISCOVERY_INTERVAL_MS: String(INTERVAL),
  },
  stdio: ["ignore", "pipe", "pipe"],
})
cleanup.push(() => viewer.kill("SIGTERM"))
const log = []
viewer.stdout.on("data", (chunk) => log.push(chunk.toString()))
viewer.stderr.on("data", (chunk) => log.push(chunk.toString()))
const base = `http://127.0.0.1:${port}`
for (let attempt = 0; attempt < 150; attempt += 1) {
  if (log.join("").includes("READY")) break
  await sleep(100)
}
if (!log.join("").includes("READY")) {
  console.error(log.join(""))
  for (const undo of cleanup.reverse()) undo()
  process.exit(2)
}

const api = async (path) => {
  const response = await fetch(`${base}${path}`)
  if (!response.ok) throw new Error(`${path}: ${response.status}`)
  return response.json()
}

/** Every agent the sidebar would draw, flattened. */
async function agents() {
  const payload = await api("/api/sessions")
  return payload.sessions.flatMap((session) => session.agents.map((agent) => ({ ...agent, session: session.name })))
}

async function spawns() {
  const health = await api("/api/health")
  return Number(health.capturePaneSpawns ?? 0)
}

function readStamp(index) {
  const file = join(root, `stamp-${index}`)
  if (!existsSync(file)) return null
  const text = readFileSync(file, "utf8").trim()
  return text ? Number(text) : null
}

async function waitFor(predicate, timeoutMs, stepMs = 40) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await predicate()
    if (value) return value
    if (Date.now() > deadline) return null
    await sleep(stepMs)
  }
}

try {
  const ready = await waitFor(async () => {
    const found = await agents()
    return found.filter((agent) => agent.status === "working").length === AGENTS ? found : null
  }, 30_000)
  if (!ready) {
    console.error("the fixture agents never reached `working`; discovery said:", JSON.stringify(await agents(), null, 2).slice(0, 2000))
    process.exit(3)
  }

  const first = await spawns()
  const samples = []
  let missed = 0
  let spawnsBefore = first

  for (let sample = 0; sample < SAMPLES; sample += 1) {
    const pane = panes[sample % panes.length]
    // Reset: wipe the dialog and wait until the sidebar stops reporting attention.
    writeFileSync(join(root, `clear-${pane.index}`), "1")
    const back = await waitFor(async () => {
      const found = await agents()
      const agent = found.find((entry) => entry.paneId && entry.name === pane.name)
      return agent && agent.status !== "attention" ? agent : null
    }, 15_000)
    if (!back) throw new Error(`the fixture agent ${pane.name} never left attention between samples`)
    // Random phase against the discovery tick, so the samples are not taken at one lucky offset.
    await sleep(Math.floor(Math.random() * INTERVAL))
    rmSync(join(root, `stamp-${pane.index}`), { force: true })
    const before = await spawns()
    const triggerAt = Date.now()
    writeFileSync(join(root, `prompt-${pane.index}`), String(triggerAt))
    const hit = await waitFor(async () => {
      const found = await agents()
      const agent = found.find((entry) => entry.name === pane.name)
      return agent && agent.status === "attention" && /permission:/.test(String(agent.statusNote)) ? { at: Date.now(), agent } : null
    }, LATENCY_MAX_MS + 2_000)
    const after = await spawns()
    if (!hit) {
      missed += 1
      samples.push({ sample, pane: pane.name, latencyMs: null, spawns: after - before })
      console.log(`FAIL sample ${sample} (${pane.name}) — no attention within ${LATENCY_MAX_MS + 2_000} ms`)
      continue
    }
    const stamp = await waitFor(async () => readStamp(pane.index), 1_000, 10)
    const paintAt = stamp ?? triggerAt
    const latency = hit.at - paintAt
    samples.push({
      sample,
      pane: pane.name,
      note: hit.agent.statusNote,
      paintAt,
      detectedAt: hit.at,
      latencyMs: latency,
      spawns: after - before,
    })
    console.log(
      `ok   sample ${sample} (${pane.name}) — ${latency} ms, ${after - before} pane reads, note ${hit.agent.statusNote}`,
    )
    void spawnsBefore
    spawnsBefore = after
  }

  const measured = samples.filter((entry) => entry.latencyMs !== null).map((entry) => entry.latencyMs).sort((a, b) => a - b)
  const percentile = (values, p) => {
    if (!values.length) return null
    const index = Math.min(values.length - 1, Math.ceil((p / 100) * values.length) - 1)
    return values[Math.max(0, index)]
  }
  const p50 = percentile(measured, 50)
  const p95 = percentile(measured, 95)
  const max = measured.length ? measured[measured.length - 1] : null
  const totalSpawns = samples.reduce((sum, entry) => sum + entry.spawns, 0)
  const summary = {
    samples: SAMPLES,
    agents: AGENTS,
    intervalMs: INTERVAL,
    measured: measured.length,
    missed,
    p50Ms: p50,
    p95Ms: p95,
    maxMs: max,
    paneReads: totalSpawns,
    gates: {
      p95: p95 !== null && p95 <= LATENCY_P95_MS ? "pass" : "fail",
      max: max !== null && max <= LATENCY_MAX_MS ? "pass" : "fail",
      missed: missed === 0 ? "pass" : "fail",
    },
  }
  console.log(JSON.stringify(summary, null, 2))
  if (summary.missed > 0) console.error("viewer log:", log.join("").slice(-3000))
  const gate = missingGate(summary)
  if (gate) console.error(`FAIL ${gate}`)
  process.exit(gate ? 1 : 0)
} catch (error) {
  console.error(`FAIL ${error instanceof Error ? error.message : String(error)}`)
  process.exit(4)
} finally {
  for (const undo of cleanup.reverse()) {
    try {
      undo()
    } catch {
      // already gone
    }
  }
}

function missingGate(summary) {
  if (summary.missed > 0) return `${summary.missed} prompt(s) went undetected`
  if (summary.p95Ms === null) return "no sample was measured"
  if (summary.p95Ms > LATENCY_P95_MS) return `p95 ${summary.p95Ms} ms exceeds ${LATENCY_P95_MS} ms`
  if (summary.maxMs > LATENCY_MAX_MS) return `max ${summary.maxMs} ms exceeds ${LATENCY_MAX_MS} ms`
  return null
}
