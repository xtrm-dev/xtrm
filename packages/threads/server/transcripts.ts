import { closeSync, openSync, readSync } from "node:fs"
import { statOnce } from "./stat-pass.ts"

function bytesFromEnv(key: string, fallback: number): number {
  const value = Number(process.env[key])
  return Number.isSafeInteger(value) && value > 0 ? value : fallback
}

// Defaults are set by the per-host memory ceiling (XTRM-1225): one viewer host with eight live
// panes, one of them a 90 MB transcript, must stay under 400 MB RSS. A 4 MB tail costs about
// 44 MB of parsed heap per pane, so eight panes alone crossed the ceiling; 1 MB keeps the whole
// host near 240 MB and the older window is still one backfill request away.
// Measured with `scripts/measure-retention.mjs --panes 8`.
export function windowBytes(): number {
  return bytesFromEnv("THREADS_TAIL_BYTES", 1 * 1024 * 1024)
}

interface Retained {
  value: unknown
  bytes: number
  file?: string
}

const lru = new Map<string, Retained>()
let bytes = 0
// The ledger charges the parsed source bytes of a window, which is roughly a third of what the
// window costs in heap. 128 MB of ledger held eight panes and their history chunks at 233 MB RSS;
// a tighter budget evicted the same windows every round and pushed RSS *up*, because each re-parse
// leaves heap behind that V8 does not return.
const budget = () => bytesFromEnv("THREADS_CACHE_BYTES", 128 * 1024 * 1024)

export function retained<T>(key: string): T | undefined {
  const entry = lru.get(key)
  if (!entry) return undefined
  lru.delete(key)
  lru.set(key, entry)
  return entry.value as T
}

export function forget(key: string): boolean {
  const entry = lru.get(key)
  if (!entry) return false
  bytes -= entry.bytes
  return lru.delete(key)
}

export function retain(key: string, value: unknown, cost: number, file?: string): void {
  forget(key)
  if (cost > budget()) return
  lru.set(key, { value, bytes: cost, file })
  bytes += cost
  while (bytes > budget()) forget(lru.keys().next().value!)
}

export function retainedKeys(prefix: string): string[] {
  return [...lru.keys()].filter((key) => key.startsWith(prefix))
}

export function dropTranscript(file: string): void {
  for (const [key, entry] of lru) if (entry.file === file) forget(key)
}

export function transcriptStats() {
  const files = new Map<string, { bytes: number; chunks: number }>()
  let projectionBytes = 0
  for (const [key, entry] of lru) {
    if (!entry.file) {
      projectionBytes += entry.bytes
      continue
    }
    const file = files.get(entry.file) ?? { bytes: 0, chunks: 0 }
    file.bytes += entry.bytes
    if (key.startsWith("chunk:")) file.chunks += 1
    files.set(entry.file, file)
  }
  return { bytes, projectionBytes, budget: budget(), chunks: [...files.values()].reduce((sum, file) => sum + file.chunks, 0), files: Object.fromEntries(files), windowBytes: windowBytes() }
}

export interface TranscriptRange { start: number; end: number }
export interface SourceRecord { file: string; offset: number; bytes: number }
export interface Chunk<T> {
  state: T
  identity: string
  nominalStart: number
  range: TranscriptRange
  offset: number
  size: number
  mtimeMs: number
  previousEnd: number
}

/** Read complete records only; retain neither the input buffer nor a decoded line array. */
export function readRecords(
  file: string,
  start: number,
  end: number,
  visit: (record: Record<string, unknown>, source: SourceRecord) => void,
): { start: number; offset: number } {
  if (start >= end) return { start, offset: start }
  const fd = openSync(file, "r")
  try {
    const prefix = start > 0 ? 1 : 0
    const buffer = Buffer.allocUnsafe(end - start + prefix)
    let read = 0
    while (read < buffer.length) {
      const count = readSync(fd, buffer, read, buffer.length - read, start - prefix + read)
      if (count === 0) break
      read += count
    }
    const data = buffer.subarray(0, read)
    let i = prefix
    if (prefix && data[0] !== 10) {
      const nl = data.indexOf(10, i)
      if (nl < 0) return { start: end, offset: end }
      i = nl + 1
    }
    const first = start + i - prefix
    for (;;) {
      const newline = data.indexOf(10, i)
      if (newline < 0) break
      let parsed: unknown
      try {
        parsed = JSON.parse(data.toString("utf8", i, newline))
      } catch {
        // Ignore malformed complete records. An unfinished line is retried on append.
      }
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        visit(parsed as Record<string, unknown>, { file, offset: start + i - prefix, bytes: newline - i })
      }
      i = newline + 1
    }
    return { start: first, offset: start + i - prefix }
  } finally {
    closeSync(fd)
  }
}

/** The history range ends at the tail's first record, so a line crossing the cut is not lost. */
export function previousRange(end: number): TranscriptRange {
  return { start: Math.max(0, end - windowBytes()), end }
}

export function readChunk<T>(
  provider: string,
  file: string,
  range: TranscriptRange | undefined,
  fresh: (positioned: boolean) => T,
  ingest: (state: T, record: Record<string, unknown>, source: SourceRecord) => void,
  cost: (state: T) => number,
): Chunk<T> {
  const stat = statOnce(file)
  const identity = `${stat.dev}:${stat.ino}`
  const width = windowBytes()
  const end = range?.end ?? stat.size
  if (end > stat.size || (range && end - range.start > width)) throw new RangeError("invalid transcript range")
  const key = `chunk:${provider}:${file}\0${range ? `${range.start}:${end}` : "tail"}`
  let chunk = retained<Chunk<T>>(key)
  const unchanged = chunk && stat.size === chunk.size && stat.mtimeMs === chunk.mtimeMs
  const maxTail = width + Math.min(Math.floor(width / 4), 256 * 1024)
  if (!chunk || chunk.identity !== identity || stat.size < chunk.size ||
      (range && stat.size === chunk.size && !unchanged) ||
      (!range && !unchanged && (stat.size === chunk.size ||
        (chunk.nominalStart === 0 ? end > width : end - chunk.nominalStart > maxTail)))) {
    const start = range?.start ?? Math.max(0, end - width)
    chunk = {
      identity, state: fresh(Boolean(range || start)), nominalStart: start,
      range: { start, end }, offset: start, size: -1, mtimeMs: -1, previousEnd: 0,
    }
  }
  if (chunk.size !== -1 && (range || unchanged)) return chunk
  const initial = chunk.size === -1
  const read = readRecords(file, chunk.offset, end, (record, source) => ingest(chunk.state, record, source))
  if (initial) {
    // If the entire slice is inside one oversized line, make progress without reading that line.
    chunk.previousEnd = read.start === end ? chunk.nominalStart : read.start
    chunk.range.start = read.start
  } else if (chunk.range.start === chunk.offset && chunk.previousEnd === chunk.nominalStart) {
    chunk.previousEnd = read.start === end ? chunk.nominalStart : read.start
    chunk.range.start = read.start
  }
  chunk.offset = read.offset
  chunk.range.end = end
  chunk.size = stat.size
  chunk.mtimeMs = stat.mtimeMs
  // Source bytes are a charge for the surviving parsed strings; cost covers per-entry object/index overhead.
  retain(key, chunk, 512 + 2 * (end - chunk.nominalStart) + cost(chunk.state), file)
  return chunk
}

const stageNames = ["discovery", "transcriptDelta", "specialistsJoin", "serialise"] as const
type Stage = typeof stageNames[number]
const SAMPLE_LIMIT = 128
const samples = new Map<Stage, number[]>()

export function observe(stage: Stage, started: number): void {
  const recent = samples.get(stage) ?? []
  recent.push(performance.now() - started)
  if (recent.length > SAMPLE_LIMIT) recent.shift()
  samples.set(stage, recent)
}

export function timed<T>(stage: Stage, run: () => T): T {
  const started = performance.now()
  try {
    return run()
  } finally {
    observe(stage, started)
  }
}

export function stageStats() {
  return Object.fromEntries(stageNames.map((stage) => {
    const sorted = [...(samples.get(stage) ?? [])].sort((a, b) => a - b)
    const at = (p: number) => sorted[Math.ceil(sorted.length * p) - 1] ?? null
    return [stage, { count: sorted.length, p50: at(0.5), p95: at(0.95) }]
  }))
}
