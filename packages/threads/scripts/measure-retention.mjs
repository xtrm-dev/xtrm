// Transcript retention measurement (XTRM-1225).
//
// Cold runs drop the file cache and time the server's own parser and normalizer,
// followed by JSON serialization of the entire parsed window (not an HTTP response).
// Pass --expose-gc for comparable RSS deltas between runs.
//
//   node --expose-gc scripts/measure-retention.mjs <transcript.jsonl> [--runs 5] [--provider pi|claude] [--url URL]

import { closeSync, openSync, readSync, statSync } from "node:fs"
import { basename } from "node:path"

const args = process.argv.slice(2)
const file = args.find((value) => !value.startsWith("--"))
if (!file) {
  console.error("usage: node scripts/measure-retention.mjs <transcript.jsonl> [--runs N] [--provider pi|claude] [--url URL]")
  process.exit(2)
}

function flag(name, fallback) {
  const index = args.indexOf(`--${name}`)
  return index === -1 ? fallback : args[index + 1]
}

const runs = Math.max(1, Number(flag("runs", 1)))
const explicitProvider = flag("provider", null)
const healthUrl = flag("url", null)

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
const lines = []
lines.push(`# retention ${file}`)
lines.push(`provider        ${provider}`)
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
