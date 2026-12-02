// Transcript retention measurement (XTRM-1225).
//
// Cold runs drop the file cache and time the server's own parser and normalizer,
// followed by JSON serialization of the entire parsed window (not an HTTP response).
// Pass --expose-gc for comparable RSS deltas between runs.
//
//   node --expose-gc scripts/measure-retention.mjs <transcript.jsonl> [--runs 5] [--provider pi|claude] [--url URL]
// `--panes N` instead starts one in-process API server on `--port` (default 5210) with N seeded
// panes, one of them this transcript, and repeatedly reads every pane's thread: the RSS ceiling
// check for a viewer host (XTRM-1225 validation). `--pi a,b,c` supply the other panes' transcripts.

import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs"
import { basename } from "node:path"

const args = process.argv.slice(2)
const USAGE = [
  "usage:",
  "  single file:  node --expose-gc scripts/measure-retention.mjs <transcript.jsonl> [--runs N] [--provider pi|claude] [--url URL]",
  "  eight panes:  node scripts/measure-retention.mjs <transcript.jsonl> --panes 8 [--port 5210] [--iterations 12] [--pi a.jsonl,b.jsonl,...]",
  "",
  "  --panes N       start one in-process API server on --port and read every seeded pane's thread,",
  "                  one history backfill each, plus /api/sessions and /api/health, N rounds (--iterations)",
  "  --pi a,b,c      the other panes' transcripts; --panes 8 needs 7 of them",
  "  --port N        port for the seeded server (default 5210)",
  "  --iterations N  rounds to measure and to hold the RSS ceiling for (default 12)",
].join("\n")

const file = args.find((value) => !value.startsWith("--"))
if (!file) {
  console.error(USAGE)
  process.exit(2)
}

function flag(name, fallback) {
  const index = args.indexOf(`--${name}`)
  return index === -1 ? fallback : args[index + 1]
}

const runs = Math.max(1, Number(flag("runs", 1)))
const explicitProvider = flag("provider", null)
const healthUrl = flag("url", null)
const paneCount = Math.max(1, Number(flag("panes", 1)))
const panePort = Number(flag("port", 5210))
const iterations = Math.max(1, Number(flag("iterations", 12)))
const piFiles = String(flag("pi", "") || "").split(",").filter(Boolean)

/** Claude and Pi transcripts are distinguishable by their record types in the first records. */
function detectProvider(path) {
  if (explicitProvider) return explicitProvider
  if (/\/\.claude\//.test(path)) return "claude"
  if (/\/\.pi\//.test(path)) return "pi"
  let sample = ""
  try {
    const fd = openSync(path, "r")
    const buffer = Buffer.alloc(400_000)
    try {
      sample = buffer.toString("utf8", 0, readSync(fd, buffer, 0, buffer.length, 0))
    } finally {
      closeSync(fd)
    }
  } catch {
    return "pi"
  }
  const records = sample.split("\n").filter(Boolean).slice(0, 200)
  let claude = 0
  let pi = 0
  for (const line of records) {
    try {
      const record = JSON.parse(line)
      if (record.type === "message" && record.message && typeof record.message.role === "string") pi += 1
      if (["user", "assistant", "summary", "file-history-snapshot", "system"].includes(record.type) && record.sessionId) claude += 1
    } catch {
      // a partial first line is not a record
    }
  }
  return claude > pi ? "claude" : "pi"
}

const provider = detectProvider(file)
const size = statSync(file).size

/** Raw records on disk, which is the count the Issue's baseline quotes (entries merge records). */
function countRecords(path) {
  const buffer = Buffer.alloc(1 << 20)
  const fd = openSync(path, "r")
  let records = 0
  try {
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, null)
      if (read <= 0) break
      for (let index = 0; index < read; index += 1) if (buffer[index] === 10) records += 1
    }
  } finally {
    closeSync(fd)
  }
  return records
}

const records = countRecords(file)

const { parseSessionFile, dropFileCache, normalizeEvent } = await import("../server/session.ts")
const { parseClaudeFile, dropClaudeCache, normalizeClaudeEvent } = await import("../server/claude.ts")
const parser = provider === "claude" ? parseClaudeFile : parseSessionFile
const normalize = provider === "claude" ? normalizeClaudeEvent : normalizeEvent
const drop = provider === "claude" ? dropClaudeCache : dropFileCache

/** The chunk store does not exist before this change; report its numbers when it is there. */
const store = await import("../server/transcripts.ts").then((module) => module).catch(() => null)

const agent = { id: "%measure", name: basename(file, ".jsonl") }
const samples = []
let events = 0
let peakKb = 0
let cached = null

function gc() {
  if (typeof globalThis.gc === "function") globalThis.gc()
}

for (let run = 0; run < runs; run += 1) {
  drop(file)
  store?.dropTranscript(file)
  gc()
  await new Promise((resolve) => setImmediate(resolve))
  const rssBefore = process.memoryUsage().rss
  const started = performance.now()

  const parsed = parser(file)
  const parsedAt = performance.now()
  events = parsed.events.length

  // `seqBase` arrives with the windowed parser; a build without it numbers records from zero.
  const base = parsed.seqBase ?? 0
  const normalized = parsed.events.map((raw, index) => {
    const id = typeof raw?.id === "string" ? raw.id : null
    return normalize(raw, agent, base + index, id ? parsed.branchIds.has(id) : true, { raw: false })
  })
  const normalizedAt = performance.now()
  const json = JSON.stringify(normalized)
  const serialisedAt = performance.now()
  const rssAfter = process.memoryUsage().rss
  peakKb = process.resourceUsage().maxRSS

  samples.push({
    parse: parsedAt - started,
    normalize: normalizedAt - parsedAt,
    serialise: serialisedAt - normalizedAt,
    total: serialisedAt - started,
    rssDelta: rssAfter - rssBefore,
    rssAfter,
    bytes: json.length,
  })
  cached = store?.transcriptStats?.() ?? null
}

function percentile(values, fraction) {
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1))
  return sorted[index]
}

function ms(value) {
  if (value == null) return "n/a"
  return value >= 100 ? `${Math.round(value)} ms` : `${value.toFixed(1)} ms`
}

function mb(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}

const pick = (key) => samples.map((sample) => sample[key])
// The fixture the numbers came from, printed with them: a body that quotes a fixture size has to be
// reproducible from the run, not remembered (XTRM-1225 seconder round).
const fixtureText = (files) => {
  const total = files.reduce((sum, path) => sum + statSync(path).size, 0)
  const largest = files.reduce((big, path) => Math.max(big, statSync(path).size), 0)
  return `${files.length} file${files.length === 1 ? "" : "s"}, ${total.toLocaleString()} bytes (${mb(total)}), largest ${mb(largest)}`
}
const lines = []
lines.push(`# retention ${file}`)
lines.push(`provider        ${provider}`)
lines.push(`fixture         ${fixtureText([file])}`)
lines.push(`file            ${mb(size)} (${size.toLocaleString()} bytes)`)
lines.push(`records         ${records.toLocaleString()} on disk`)
lines.push(`events          ${events.toLocaleString()} viewer events`)
lines.push(`runs            ${runs}${runs > 1 ? " (cold each run: caches dropped)" : " (cold)"}`)
lines.push("")
lines.push(`parse ms        p50 ${ms(percentile(pick("parse"), 0.5))}  p95 ${ms(percentile(pick("parse"), 0.95))}  max ${ms(Math.max(...pick("parse")))}`)
lines.push(`total ms        p50 ${ms(percentile(pick("total"), 0.5))}  p95 ${ms(percentile(pick("total"), 0.95))}  max ${ms(Math.max(...pick("total")))}`)
lines.push(`rss delta       mean ${mb(samples.reduce((sum, sample) => sum + sample.rssDelta, 0) / samples.length)}  max ${mb(Math.max(...pick("rssDelta")))}  peak maxRSS ${mb(peakKb * 1024)}`)
lines.push("")
lines.push("stage p50/p95")
lines.push(`  parse         p50 ${ms(percentile(pick("parse"), 0.5))}  p95 ${ms(percentile(pick("parse"), 0.95))}`)
lines.push(`  normalize     p50 ${ms(percentile(pick("normalize"), 0.5))}  p95 ${ms(percentile(pick("normalize"), 0.95))}`)
lines.push(`  serialize     p50 ${ms(percentile(pick("serialise"), 0.5))}  p95 ${ms(percentile(pick("serialise"), 0.95))}`)
lines.push(`  payload       ${mb(samples[samples.length - 1].bytes)} of JSON for the parsed window`)

if (cached) {
  lines.push("")
  lines.push(`cached bytes    ${mb(cached.bytes)} of a ${mb(cached.budget)} budget`)
  lines.push(`cached chunks   ${cached.chunks} chunks in ${Object.keys(cached.files).length} file(s)`)
  lines.push(`window bytes    ${cached.windowBytes.toLocaleString()} (configured)`)
} else {
  lines.push("")
  lines.push("cached bytes    n/a (no windowed cache in this build)")
}

if (healthUrl) {
  try {
    const health = await (await fetch(`${healthUrl.replace(/\/$/, "")}/api/health`)).json()
    lines.push("")
    lines.push(`server rss      ${mb(health.rss ?? 0)} (${healthUrl})`)
    for (const [stage, sample] of Object.entries(health.stages ?? {})) {
      lines.push(`  ${stage.padEnd(12)} p50 ${ms(sample.p50)}  p95 ${ms(sample.p95)}  n ${sample.count}`)
    }
  } catch (error) {
    lines.push("")
    lines.push(`server          ${healthUrl} unreachable: ${error instanceof Error ? error.message : error}`)
  }
}

console.log(lines.join("\n"))

/** The 8-pane host check: one in-process server, every pane read repeatedly, RSS against the ceiling. */
async function panesScenario() {
  const { createServer } = await import("node:http")
  const api = await import("../server/api.ts")
  const files = [file, ...piFiles].slice(0, paneCount)
  if (files.length < paneCount) throw new Error(`--panes ${paneCount} needs ${paneCount - 1} --pi files`)
  const agents = files.map((path, index) => ({
    id: `%${index + 1}`, paneId: `%${index + 1}`, panePid: 1000 + index, piPid: 2000 + index,
    provider: detectProvider(path), tmuxSession: "measure", windowIndex: index, windowId: `@${index + 1}`,
    windowName: `pane-${index + 1}`, paneIndex: 0, name: `pane-${index + 1}`, title: `pane-${index + 1}`,
    cwd: "/tmp/measure", role: null, sessionFile: path, sessionId: `pane-${index + 1}`,
    sessionName: `pane-${index + 1}`, model: null, thinkingLevel: null, modifiedAt: Date.now(),
    lastWriteAt: Date.now(), eventCount: 0, status: "idle", statusNote: null,
  }))
  const found = { sessions: [{ name: "measure", serverId: "measure:tmux", agents }] }
  api.seedDiscovery(found)
  const server = createServer((req, res) => void api.handleApi(req, res))
  await new Promise((resolve) => server.listen(panePort, "127.0.0.1", resolve))
  const origin = `http://127.0.0.1:${panePort}`
  const times = { thread: [], sessions: [], history: [] }
  const rss = []
  const vm = []
  // The host ceiling is read from the kernel, not from the process's own accounting.
  const vmRss = () => Number(/VmRSS:\s+(\d+) kB/.exec(readFileSync("/proc/self/status", "utf8"))?.[1] ?? 0) * 1024
  let cache = null
  let health = { body: { stages: {} } }
  const read = async (path) => {
    const started = performance.now()
    const res = await fetch(origin + path)
    const text = await res.text()
    if (res.status !== 200) throw new Error(`${path} -> ${res.status} ${text.slice(0, 200)}`)
    return { body: JSON.parse(text), ms: performance.now() - started }
  }
  try {
    for (let round = 0; round < iterations; round += 1) {
      for (const agent of agents) {
        const route = `/api/thread?session=measure&p=${encodeURIComponent(agent.paneId)}&scope=branch&limit=50`
        const { body, ms: took } = await read(route)
        times.thread.push(took)
        if (agent.sessionFile === file && body.earlier != null) {
          times.history.push((await read(`${route}&before=${encodeURIComponent(body.earlier)}&revision=${encodeURIComponent(body.revision)}`)).ms)
        }
      }
      times.sessions.push((await read("/api/sessions")).ms)
      health = await read("/api/health")
      rss.push(health.body.rss)
      vm.push(vmRss())
      cache = health.body.cache
    }
  } finally {
    api.resetDiscovery()
    await new Promise((resolve) => server.close(resolve))
  }
  const out = []
  out.push("")
  out.push(`# ${paneCount} panes on 127.0.0.1:${panePort}, ${iterations} rounds, ${files.length} transcripts`)
  out.push(`fixture          ${fixtureText(files)}`)
  out.push(`thread read      p50 ${ms(percentile(times.thread, 0.5))}  p95 ${ms(percentile(times.thread, 0.95))}  n ${times.thread.length}`)
  out.push(`history backfill p50 ${ms(percentile(times.history, 0.5))}  p95 ${ms(percentile(times.history, 0.95))}  n ${times.history.length}`)
  out.push(`/api/sessions    p50 ${ms(percentile(times.sessions, 0.5))}  p95 ${ms(percentile(times.sessions, 0.95))}  n ${times.sessions.length}`)
  out.push(`rss              max ${mb(Math.max(...rss))}  last ${mb(rss[rss.length - 1])}  ceiling 400.0 MiB`)
  out.push(`rss per round    ${rss.map((value) => Math.round(value / 1048576)).join(" ")} MiB`)
  out.push(`VmRSS max        ${mb(Math.max(...vm))} (/proc/self/status, ${vm.map((value) => Math.round(value / 1048576)).join(" ")} MiB per round)`)
  if (cache) {
    out.push(`cached bytes     ${mb(cache.bytes)} of a ${mb(cache.budget)} budget (${cache.chunks} chunks, ${mb(cache.projectionBytes ?? 0)} projections)`)
  }
  out.push(`ceiling          ${vm.every((value) => value <= 400 * 1024 * 1024) ? "held on every round" : "EXCEEDED"}`)
  for (const [stage, sample] of Object.entries(health.body.stages ?? {})) {
    out.push(`  ${stage.padEnd(14)} p50 ${ms(sample.p50)}  p95 ${ms(sample.p95)}  n ${sample.count}`)
  }
  console.log(out.join("\n"))
}

if (paneCount > 1) await panesScenario()
