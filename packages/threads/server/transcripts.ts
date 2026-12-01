import { closeSync, fstatSync, openSync, readSync } from "node:fs"
import { statOnce } from "./stat-pass.ts"

const warned = new Set<string>()

function warnOnce(tag: string, message: string): void {
  if (warned.has(tag)) return
  warned.add(tag)
  console.warn(message)
}

/**
 * A window must hold the ordinary transcript record. Below this a request reads almost nothing and
 * the thread renders empty with no error at all, so the value is raised to the floor and said so
 * once, instead of answering silence to a configuration mistake (XTRM-1225 review, M3). One
 * kilobyte is smaller than a real message record, which is why the floor is 4 KiB: a smaller window
 * would step over most of a real transcript.
 */
const MIN_WINDOW = 4 * 1024

function bytesFromEnv(key: string, fallback: number, floor = 1): number {
  const value = Number(process.env[key])
  if (!Number.isSafeInteger(value) || value <= 0) return fallback
  if (value < floor) {
    warnOnce(`${key}:${floor}`, `[threads] ${key}=${value} raised to ${floor}: a smaller value cannot hold a record`)
    return floor
  }
  return value
}

// Defaults are set by the per-host memory ceiling (XTRM-1225): one viewer host with eight live
// panes, one of them a 90 MB transcript, must stay under 400 MB RSS. A 4 MB tail costs about
// 44 MB of parsed heap per pane, so eight panes alone crossed the ceiling; 1 MB keeps the whole
// host near 240 MB and the older window is still one backfill request away.
// Measured with `scripts/measure-retention.mjs --panes 8`.
export function windowBytes(): number {
  return bytesFromEnv("THREADS_TAIL_BYTES", 1 * 1024 * 1024, MIN_WINDOW)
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
function budgetBytes(): number {
  const value = bytesFromEnv("THREADS_CACHE_BYTES", 128 * 1024 * 1024, MIN_WINDOW)
  // A ledger below one window retains nothing, so every request re-parses and the cache churns
  // instead of saving work. Warn rather than accept the request silently.
  if (value < windowBytes()) {
    warnOnce("THREADS_CACHE_BYTES:window",
      `[threads] THREADS_CACHE_BYTES=${value} is smaller than one ${windowBytes()}-byte window: nothing can be retained`)
  }
  return value
}

const budget = budgetBytes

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
  if (cost > budget()) {
    // Dropping it silently would look like a cache hit that never comes: the client then reloads
    // the same window on every request (XTRM-1225 review, L2).
    warnOnce(`oversize:${key.split("\0")[0]}`,
      `[threads] ${cost} bytes exceed the ${budget()}-byte budget: ${key.split("\0")[0]} is not retained`)
    return
  }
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
  return { bytes, projectionBytes, budget: budget(), skipped: skipStats(), chunks: [...files.values()].reduce((sum, file) => sum + file.chunks, 0), files: Object.fromEntries(files), windowBytes: windowBytes() }
}

export interface TranscriptRange { start: number; end: number }
export interface SourceRecord {
  file: string
  offset: number
  bytes: number
  /** `dev:ino` recorded when the record was read, so a preview can prove the offset still holds. */
  identity?: string
}
/** A record longer than one window: no window can hold it, so it is stepped over and reported. */
export interface ReadSkip { start: number; end: number }
export interface ReadOutcome { start: number; offset: number; skipped?: ReadSkip }
export interface Chunk<T> {
  state: T
  identity: string
  nominalStart: number
  range: TranscriptRange
  offset: number
  size: number
  mtimeMs: number
  previousEnd: number
  /** A record this chunk stepped over because it does not fit a window. */
  skipped?: ReadSkip
}

const SCAN_BYTES = 1 << 20
/** A skip is reported, never used to walk a whole file: past this the record is treated as EOF. */
const SCAN_LIMIT = 64 * 1024 * 1024

/** Byte after the previous newline at or before `position`, or 0 at the file start. */
function recordStart(fd: number, position: number): number {
  let cursor = position
  const buffer = Buffer.allocUnsafe(SCAN_BYTES)
  const scanned = Math.min(position, SCAN_LIMIT)
  while (cursor > 0 && position - cursor < scanned) {
    const from = Math.max(0, cursor - SCAN_BYTES)
    const count = readSync(fd, buffer, 0, cursor - from, from)
    if (count <= 0) return 0
    const newline = buffer.subarray(0, count).lastIndexOf(10)
    if (newline >= 0) return from + newline + 1
    cursor = from
  }
  return 0
}

/** Byte after the next newline at or after `position`, or `size` past the scan limit. */
function recordEnd(fd: number, position: number, size: number): number {
  let cursor = position
  const buffer = Buffer.allocUnsafe(SCAN_BYTES)
  while (cursor < size && cursor - position < SCAN_LIMIT) {
    const count = readSync(fd, buffer, 0, Math.min(SCAN_BYTES, size - cursor), cursor)
    if (count <= 0) return size
    const newline = buffer.subarray(0, count).indexOf(10)
    if (newline >= 0) return cursor + newline + 1
    cursor += count
  }
  return size
}

const skips = { records: 0, bytes: 0 }

/** How many transcript records the server had to step over, for /api/health. */
export function skipStats(): { records: number; bytes: number } {
  return { ...skips }
}

/** Read complete records only; retain neither the input buffer nor a decoded line array. */
export function readRecords(
  file: string,
  start: number,
  end: number,
  visit: (record: Record<string, unknown>, source: SourceRecord) => void,
): ReadOutcome {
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
    /** Byte before which this window's leading partial record starts. */
    let leading: number | null = null
    if (prefix && data[0] !== 10) {
      const nl = data.indexOf(10, i)
      if (nl < 0) {
        // One record covers this whole window, and every other window of the same width: it is
        // unreachable, not merely slow. Say where it starts and ends so the caller can step over it
        // instead of stalling on a window that can never contain a record (XTRM-1225 review, B1).
        const size = fstatSync(fd).size
        const recordAt = recordStart(fd, start)
        const recordAfter = recordEnd(fd, start, size)
        skips.records += 1
        skips.bytes += recordAfter - recordAt
        console.warn(
          `[threads] transcript record too large for the ${windowBytes()}-byte window; skipped ${recordAfter - recordAt} bytes at ${recordAt} of ${file}`,
        )
        return { start: recordAt, offset: recordAfter, skipped: { start: recordAt, end: recordAfter } }
      }
      leading = recordStart(fd, start)
      i = nl + 1
    }
    const first = start + i - prefix
    let visited = 0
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
      visited += 1
      i = newline + 1
    }
    const offset = start + i - prefix
    if (!visited && leading !== null) {
      // Every byte of this window belongs to one record that started before the window. Return that
      // record's own start, never the window edge, or the caller's history cursor lands mid-record
      // and the next window is the same unreachable one (XTRM-1225 review, B1).
      if (offset - leading > end - start) {
        skips.records += 1
        skips.bytes += offset - leading
        console.warn(
          `[threads] transcript record too large for the ${windowBytes()}-byte window; skipped ${offset - leading} bytes at ${leading} of ${file}`,
        )
        return { start: leading, offset, skipped: { start: leading, end: offset } }
      }
      return { start: leading, offset }
    }
    return { start: first, offset }
  } finally {
    closeSync(fd)
  }
}

/** The history range ends at the tail's first record, so a line crossing the cut is not lost. */
export function previousRange(end: number): TranscriptRange {
  return { start: Math.max(0, end - windowBytes()), end }
}

export interface ReadOptions {
  /**
   * Read from byte 0 whatever the window size. Only for a surface an operator opens on demand
   * (the activation detail): it is charged to the same ledger, so retention stays bounded, but
   * nothing on the poll path uses it (XTRM-1225 review, B2).
   */
  whole?: boolean
}

export function readChunk<T>(
  provider: string,
  file: string,
  range: TranscriptRange | undefined,
  fresh: (positioned: boolean) => T,
  ingest: (state: T, record: Record<string, unknown>, source: SourceRecord) => void,
  cost: (state: T) => number,
  options?: ReadOptions,
): Chunk<T> {
  const whole = options?.whole === true
  const stat = statOnce(file)
  const identity = `${stat.dev}:${stat.ino}`
  const width = windowBytes()
  const end = range?.end ?? stat.size
  if (end > stat.size || (!whole && range && end - range.start > width)) throw new RangeError("invalid transcript range")
  const positioned = whole || Boolean(range)
  const key = `chunk:${provider}:${file}\0${whole ? "whole" : range ? `${range.start}:${end}` : "tail"}`
  let chunk = retained<Chunk<T>>(key)
  const unchanged = chunk && stat.size === chunk.size && stat.mtimeMs === chunk.mtimeMs
  const maxTail = width + Math.min(Math.floor(width / 4), 256 * 1024)
  if (!chunk || chunk.identity !== identity || stat.size < chunk.size ||
      (positioned && stat.size === chunk.size && !unchanged) ||
      (!positioned && !unchanged && (stat.size === chunk.size ||
        (chunk.nominalStart === 0 ? end > width : end - chunk.nominalStart > maxTail)))) {
    const start = whole ? 0 : range?.start ?? Math.max(0, end - width)
    chunk = {
      identity, state: fresh(positioned || Boolean(start)), nominalStart: start,
      range: { start, end }, offset: start, size: -1, mtimeMs: -1, previousEnd: 0,
    }
  }
  if (chunk.size !== -1 && (positioned || unchanged)) return chunk
  const initial = chunk.size === -1
  let visited = 0
  const visit = (record: Record<string, unknown>, source: SourceRecord) => {
    visited += 1
    ingest(chunk!.state, record, source)
  }
  let read = readRecords(file, chunk.offset, end, visit)
  // A tail window that lands inside one record can never render it. End the window at that record
  // and read the messages before it, so a file with rows never renders as an empty thread; the
  // skipped record is reported instead of disappearing (XTRM-1225 review, B1).
  if (initial && !positioned) {
    for (let attempt = 0; attempt < 4 && visited === 0 && read.skipped && read.skipped.start > 0; attempt += 1) {
      const tailEnd = read.skipped.start
      const tailStart = Math.max(0, tailEnd - width)
      chunk.nominalStart = tailStart
      chunk.range = { start: tailStart, end: tailEnd }
      chunk.offset = tailStart
      read = readRecords(file, tailStart, tailEnd, visit)
    }
  }
  chunk.skipped = read.skipped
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
