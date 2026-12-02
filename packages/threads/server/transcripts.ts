import { closeSync, fstatSync, openSync, readSync } from "node:fs"
import { statOnce } from "./stat-pass.ts"

const warned = new Set<string>()

export function warnOnce(tag: string, message: string): void {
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

/**
 * One rule for both knobs: a value that is not a safe integer ≥ the floor is refused, named once,
 * and raised to the floor. Falling back to a default silently made `0`, `abc` and `-5` look like an
 * accepted setting while `1` was reported, which is the same class of quiet disagreement this PR
 * removes elsewhere (XTRM-1225 review, M3). An unset or empty variable still means "use the
 * default": nothing was asked for, so nothing is refused.
 */
function bytesFromEnv(key: string, fallback: number, floor = 1): number {
  const raw = process.env[key]
  if (raw === undefined || raw.trim() === "") return fallback
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < floor) {
    warnOnce(`${key}:${raw}`, `[threads] ${key}=${raw} refused and raised to ${floor}: a window must be a whole number of bytes, at least ${floor}`)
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

export const budget = budgetBytes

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
/**
 * A record longer than one window: no window can hold it, so it is stepped over and reported.
 * `start` is `UNREADABLE` when the record is longer than the scan cap and its start cannot be found;
 * the accounting then books the cap plus one byte, an explicit lower bound rather than a measurement
 * (XTRM-1225 review 6140806903, B1 / XTRM-1240).
 */
export interface ReadSkip { start: number; end: number }
export interface ReadOutcome {
  start: number
  offset: number
  skipped?: ReadSkip
  /**
   * Byte where the file's last record begins, set only when the read reached a file whose last byte is
   * not a newline — a record still being written. The reader suppresses it while the file grows and
   * reports it once the size has stopped moving (XTRM-1225 review 6140806903, item 5).
   */
  open?: number
}
export interface Chunk<T> {
  state: T
  identity: string
  nominalStart: number
  range: TranscriptRange
  offset: number
  size: number
  mtimeMs: number
  previousEnd: number
  /**
   * A record this chunk had to step over: no window can hold it, so the window that mentions it is
   * a partial view of the file even when it starts at byte 0. A row reads the tail window, so it
   * cannot re-derive this from `range.start` — a dropped record at EOF leaves `range.start` at 0
   * (XTRM-1225 review 6140806903, major 1).
   */
  skipped?: ReadSkip
  /**
   * Where the unfinished tail record began on the last read, and the size the file had then. Carried on
   * the chunk so the next read can tell a growing file (retry, say nothing) from one that stopped
   * growing (a process died mid-write, so the record is final and must be named).
   */
  tailOpen?: number
  tailSize?: number
}

const SCAN_BYTES = 1 << 20
/** A skip is reported, never used to walk a whole file: past this the record is treated as EOF. */
const SCAN_LIMIT = 64 * 1024 * 1024

/**
 * The record below this one is longer than `SCAN_LIMIT`, so its start cannot be found. Distinct from
 * 0, which means the file start: a caller that cannot tell them answers "end of history" while
 * readable rows sit below the unreadable record (XTRM-1225 review 6140806903, item 5).
 */
export const UNREADABLE = -1

/** Byte after the previous newline at or before `position`, 0 at the file start, `UNREADABLE` at the cap. */
function recordStart(fd: number, position: number): number {
  let cursor = position
  const buffer = Buffer.allocUnsafe(SCAN_BYTES)
  const scanned = Math.min(position, SCAN_LIMIT)
  while (cursor > 0 && position - cursor < scanned) {
    const from = Math.max(0, cursor - SCAN_BYTES)
    const count = readSync(fd, buffer, 0, cursor - from, from)
    if (count <= 0) return UNREADABLE
    const newline = buffer.subarray(0, count).lastIndexOf(10)
    if (newline >= 0) return from + newline + 1
    cursor = from
  }
  return position - cursor >= scanned && cursor > 0 ? UNREADABLE : 0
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

/**
 * Whether the file's last byte is a newline, so its last record is complete. An unterminated record is
 * still being written: no window can hold it yet, but it is not unreachable (XTRM-1225 review
 * 6140806903, item 5).
 */
/**
 * One byte of evidence decides whether the mark left by an unreadable record sits on its newline or
 * inside its payload, which is the difference between "this record grew" and "another record started".
 * The probe reports a byte only when it read one (review 6142543507).
 */
/**
 * A probe that could not read answers `NO_BYTE`, and `NO_BYTE` is not evidence: a read that failed
 * says nothing about whether the record at that offset ended. Callers must treat it as unknown.
 *
 * Not `-1`: that is {@link UNREADABLE}, the sentinel for a record whose start is beyond the scan cap,
 * and one value for two meanings invites a caller to confuse "no byte" with "no start".
 */
export const NO_BYTE = -2

type ByteProbe = (file: string, position: number) => number

let probeOverride: ByteProbe | null = null

/**
 * Test seam: replace the one-byte probe. A read failure is not reproducible on demand, and the caller
 * must count an unknowable record rather than stay silent, so the test has to be able to fail the
 * probe. Production never sets this.
 */
export function setByteProbe(probe: ByteProbe | null): void {
  probeOverride = probe
}

function warnUnknownProbe(file: string, position: number): void {
  warnOnce(
    `probe:${file}:${position}`,
    `[threads] could not read the byte at ${position} of ${file}, so the record is booked where the read stopped and this account becomes a floor rather than a count`,
  )
}

function byteAt(file: string, position: number): number {
  if (probeOverride !== null) return probeOverride(file, position)
  let fd: number | undefined
  try {
    fd = openSync(file, "r")
    const buffer = Buffer.allocUnsafe(1)
    return readSync(fd, buffer, 0, 1, position) === 1 ? buffer[0] : NO_BYTE
  } catch {
    return NO_BYTE
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function terminated(fd: number, size: number): boolean {
  if (size <= 0) return true
  const buffer = Buffer.allocUnsafe(1)
  return readSync(fd, buffer, 0, 1, size - 1) === 1 && buffer[0] === 10
}

/**
 * Where the file's unfinished last record begins, when this read reached the end of a file whose last
 * byte is not a newline. `undefined` for every other read: a window that ends before EOF is not looking
 * at the tail, and a terminated file has no unfinished record. The caller retries it while the file
 * grows and reports it once the size stops moving (XTRM-1225 review 6140806903, item 5).
 */
function unfinished(fd: number, end: number, start: number): number | undefined {
  const stat = fstatSync(fd)
  return end === stat.size && !terminated(fd, stat.size) ? start : undefined
}

interface Coverage {
  /** Every record start at or below this one has been accounted for. */
  oldest: number
  /** Every record start at or above this one has been accounted for. */
  newest: number
  records: number
  bytes: number
  /**
   * How many of {@link records} were counted from an unmeasurable start, i.e. as one record for a gap
   * whose boundaries both lie beyond the scan cap. Those counts are floors: a gap that spans more than
   * one record is booked once, with `SCAN_LIMIT + 1` bytes for its length.
   */
  blindRecords: number
  /**
   * One of the probes near {@link blind} could not read, so a record may or may not have continued
   * past the mark. The account is then a floor: the count is what could be proved, not what the file
   * holds (XTRM-1225 round 11, item 2).
   */
  floorUnknown: boolean
  /** The file size the account was written against, so a shrink is visible without a chunk. */
  size: number
  /** The file's write time when the account was written; a change is when the stamps are checked. */
  mtimeMs: number
  /** Hash of the file's first {@link HEAD_STAMP} bytes: a rewrite that keeps the size does not keep this. */
  head: number
  /** Hash of {@link STAMP_BYTES} bytes at each booked start, so a truncate-and-rewrite is visible. */
  stamps: Map<number, number>
  /** `dev:ino` of the file these watermarks describe: a replaced file is a different file. */
  identity: string | null
  /**
   * The highest end of a record whose start could not be found. Such a record cannot be placed on the
   * interval, so its repeats are deduped by this watermark instead: a second walk that reaches the
   * same unreadable record adds nothing, and a located record below it is still counted (XTRM-1240).
   */
  blind: number
}
// Per file as well as in total: a page names what its own agents lost, /api/health totals the
// process. Both read accounts from this one place, so the two cannot drift (XTRM-1225 seconder
// round: the page said 1 record while health had counted 2).
//
// The bookkeeping is a coverage INTERVAL per file, not a set of offsets: walking descends from the
// tail, so account one skip and everything between it and the tail is covered; a walk that ascends
// from the file start covers the other end. A re-read, a second click and the interleaved activation
// view then cost nothing, and memory is O(files) instead of one entry per unreadable record
// (XTRM-1225 review 6140806903, item 2: a bounded set of offsets re-counted a record past its
// ceiling, 4216 records walking to 4338).
const skipsByFile = new Map<string, Coverage>()
/**
 * How many records of one file are logged one by one before the log goes quiet. The COUNT does not
 * stop at this limit — only the per-record line does, once, so a transcript full of unreadable
 * records does not fill the log and the totals stay exact past it (XTRM-1225 review, minor; item 2).
 */
export const COUNTED_LIMIT = 4096

const HEAD_STAMP = 512
const STAMP_BYTES = 32
const STAMP_LIMIT = 64

/**
 * FNV-1a of up to `length` bytes at `offset`. Cheap evidence that the bytes an account describes are
 * still the bytes on disk: one pread, no parse, and nothing retained beyond a number
 * (XTRM-1225 round 13).
 */
function hashAt(file: string, offset: number, length: number): number {
  let fd: number
  try {
    fd = openSync(file, "r")
  } catch {
    return 0
  }
  try {
    const buffer = Buffer.allocUnsafe(length)
    let read: number
    try {
      read = readSync(fd, buffer, 0, length, offset)
    } catch {
      return 0
    }
    let hash = 0x811c9dc5
    for (let index = 0; index < read; index += 1) hash = Math.imul(hash ^ buffer[index], 0x01000193) >>> 0
    return hash === 0 ? 1 : hash
  } finally {
    closeSync(fd)
  }
}

/**
 * True when this account describes bytes that are no longer there. Three signals, in cost order: the
 * file is shorter than when the account was written; its first `HEAD_STAMP` bytes changed (a rewrite at
 * the same size); or, when the file was written since, one of the booked starts no longer holds the
 * bytes booked there — which is how an in-place truncate followed by a larger rewrite is caught without
 * having seen the truncate (XTRM-1225 round 13, defect 2).
 */
function accountIsStale(known: Coverage, file: string, stat: { size: number; mtimeMs: number }): boolean {
  if (known.size > 0 && stat.size < known.size) return true
  if (known.head !== 0 && hashAt(file, 0, HEAD_STAMP) !== known.head) return true
  if (known.mtimeMs !== stat.mtimeMs) {
    for (const [offset, hash] of known.stamps) if (hashAt(file, offset, STAMP_BYTES) !== hash) return true
  }
  return false
}

/**
 * Forget the watermarks of one file. The only caller is `readChunk`, and it calls this in two cases:
 * the file's `dev:ino` changed (a replaced file is a different file, so its skips are its own), or the
 * file shrank in place (an in-place truncate keeps the inode, so without this a file that no longer
 * holds the bytes keeps reporting them as skipped — XTRM-1225 round 11, item 1). There is no identity
 * parameter to compare — the caller already made that decision, and the previous version carried a
 * parameter nothing passed whose branch was inverted against its own name (XTRM-1225 review
 * 6140806903, item 6).
 */
export function resetSkips(file: string): void {
  skipsByFile.delete(file)
}

/**
 * Report one record that no window can hold, and mark the stretch the caller traversed: `from` is
 * where the walk came from, so accounting can cover `[start, from]` instead of a single offset.
 * Returns the skip so the caller carries it to the payload: a drop the page does not show is the
 * defect this reports (XTRM-1225 review, B1).
 */
function reportSkip(file: string, start: number, end: number, from = end, identity?: string): ReadSkip {
  const seen = skipsByFile.get(file)
  const fresh: Coverage = { oldest: Number.POSITIVE_INFINITY, newest: Number.NEGATIVE_INFINITY, records: 0, bytes: 0, blindRecords: 0, floorUnknown: false, size: 0, mtimeMs: 0, head: 0, stamps: new Map(), identity: identity ?? null, blind: 0 }
  const coverage = seen && (!identity || seen.identity === identity) ? seen : fresh
  // Record what the file looked like at this observation, on every path including the unreadable one:
  // the size an account was written against is what makes a later shrink visible even when no chunk was
  // retained, and the head hash is what makes an in-place rewrite visible when the size is not smaller
  // (XTRM-1225 round 13, defects 1 and 2).
  const mark = (): void => {
    const now = statOnce(file)
    coverage.size = now.size
    coverage.mtimeMs = now.mtimeMs
    if (coverage.head === 0) coverage.head = hashAt(file, 0, HEAD_STAMP)
  }
  mark()
  if (start === UNREADABLE) {
    // The start is beyond the scan cap, so the span cannot be measured and no watermark may claim it:
    // a claimed range would dedupe a record inside it and lose that record for good (XTRM-1225 review
    // 6140806903, B1). Count it, book the floor of its length, and dedupe repeats by the boundary it
    // ends at, so a second walk over the same record adds nothing (XTRM-1240).
    const floor = SCAN_LIMIT + 1
    // Whether the mark was passed by a new record or by the same record growing is decided by bytes
    // near the mark, not by the distance: distance cannot tell them apart, because a record that grows
    // past the scan cap also moves its end by more than a cap (review 6141790232 booked one record
    // twice that way).
    //
    // The mark is the position just past the last booked record. The region before the mark is
    // immutable, but the bytes after it are not, so the evidence that the booked record terminated can
    // arrive at two different offsets (review 6142345901):
    //   - `byteAt(mark - 1)` is a newline: the record we booked ended inside the extent already
    //     booked, so a new record exists when anything lies beyond the mark.
    //   - `byteAt(mark - 1)` is payload and `byteAt(mark)` is a newline: the terminator was written
    //     after the booking, exactly at the mark. A new record exists when something lies beyond the
    //     mark; when nothing does, only the terminator arrived, and the mark advances by one so the
    //     next report is not asked the same question with the same answer.
    //   - neither byte is a newline: the same record continues.
    //   - nothing is booked yet: this is the first unreadable record.
    //   - a probe that could not read is not a newline and not a `false` answer: unknown is neither,
    //     so it neither counts the record nor passes it over. The file's account becomes a floor and
    //     the failure is named once (XTRM-1225 round 11, item 2): assuming the record continued
    //     inflated the count, and assuming it ended would have hidden one.
    const unknown = (): boolean => {
      coverage.floorUnknown = true
      return false
    }
    const grew = (): boolean => {
      if (end <= coverage.blind) return false
      if (coverage.blind === 0) return true
      const before = byteAt(file, coverage.blind - 1)
      if (before === NO_BYTE) {
        warnUnknownProbe(file, coverage.blind - 1)
        return unknown()
      }
      if (before === 0x0a) return end > coverage.blind + 1
      const at = byteAt(file, coverage.blind)
      if (at === NO_BYTE) {
        warnUnknownProbe(file, coverage.blind)
        return unknown()
      }
      if (at !== 0x0a) return false
      return end > coverage.blind + 1
    }
    if (grew()) {
      coverage.records += 1
      coverage.bytes += floor
      coverage.blindRecords += 1
      coverage.blind = end
      skipsByFile.set(file, coverage)
      warnOnce(
        `unreadable:${file}:${end}`,
        `[threads] transcript record ending at ${end} of ${file} is longer than the ${SCAN_LIMIT}-byte scan cap; counted, and its length booked as at least ${floor} bytes`,
      )
    } else if (end > coverage.blind) {
      // The same record, now terminated. Move the mark without counting it again.
      coverage.blind = end
      skipsByFile.set(file, coverage)
    }
    return { start, end }
  }
  // One skip per record: a start inside the covered interval was accounted already, by this walk,
  // by a re-read, or by the activation view walking the same file from the other end.
  if (start < coverage.oldest || start >= coverage.newest) {
    const lost = end - start
    coverage.records += 1
    coverage.bytes += lost
    if (coverage.records <= COUNTED_LIMIT) {
      console.warn(
        `[threads] transcript record too large for the ${windowBytes()}-byte window; skipped ${lost} bytes at ${start} of ${file}`,
      )
    } else {
      // Once per file, not per record: the counts and the /api/health total keep moving.
      warnOnce(
        `skip-ceiling:${file}`,
        `[threads] ${COUNTED_LIMIT} records in ${file} already exceed one window; later ones are still counted, not logged one by one`,
      )
    }
  }
  coverage.oldest = Math.min(coverage.oldest, start)
  coverage.newest = Math.max(coverage.newest, from)
  // One stamp per booked start: the bytes the account claims were unreadable or overlong. Cheap to keep
  // (a number each, capped) and cheap to verify (one pread each, only after the file was written).
  if (coverage.stamps.size < STAMP_LIMIT) coverage.stamps.set(start, hashAt(file, start, STAMP_BYTES))
  skipsByFile.set(file, coverage)
  return { start, end }
}

/**
 * How many distinct transcript records the server had to step over, for /api/health. Summed from the
 * per-file accounts rather than counted a second time here: the page reads one file's entry and health
 * reads all of them, so a reset reaches both and the two cannot disagree about the same file (XTRM-1225
 * round 12, item 1 — the globals this used to read were never decremented).
 */
export function skipStats(): { records: number; bytes: number; partial: boolean } {
  let records = 0
  let bytes = 0
  let partial = false
  for (const account of skipsByFile.values()) {
    records += account.records
    bytes += account.bytes
    partial = partial || account.blindRecords > 0 || account.floorUnknown
  }
  return { records, bytes, partial }
}

/**
 * What one transcript lost, for the page that renders it. A page reports every record any of its
 * agents stepped over, not the last one, and one record is counted once whatever the number of
 * re-reads or interleaved readers (XTRM-1225 review 6140806903, item 2).
 *
 * What the count proves and what it does not. A record whose start the reader could locate is counted
 * exactly once, at the first report that observes its end — before the mark or at it — so one still
 * growing is counted when its terminator is seen, not when it was written (review 6142345901).
 *
 * A blind gap is different, and this is where the count is a floor. When a record's start is more than
 * `SCAN_LIMIT` bytes behind the window, no boundary is reachable, so the gap between the mark and the
 * window is booked as ONE record with `SCAN_LIMIT + 1` bytes, however many records it holds. Layout
 * that shows it: a header, then a 65 MiB record with no newline, then a read; then in one write
 * `"\n" + 65 MiB + "\n"`, then a read again — two terminated, unreadable records are reported as one
 * record and 67,108,865 bytes. Both figures are honest lower bounds there, and `skipIsFloor` says so
 * per file; `grew()` never runs on that path, because there is no boundary for it to examine.
 *
 * A probe that could not read is the third way an account becomes a floor: the byte that decides
 * whether the booked record continued is unavailable, so nothing is counted and `floorUnknown` is set.
 * The count stays what could be proved instead of rising on an assumption.
 *
 * {@link ThreadPayload.skipped} carries `partial` for exactly this, so the flag and this comment say
 * one thing: partial means "records is a lower bound", never "the window was cut".
 */
export function skipStatsFor(file: string | null | undefined): { records: number; bytes: number; partial: boolean } {
  const seen = file ? skipsByFile.get(file) : undefined
  // Only the fields the page, the health payload and the skipped-records marker read: the coverage
  // bookkeeping above is internal, and a caller that compared whole objects would otherwise see the
  // watermarks as part of the answer.
  return seen ? { records: seen.records, bytes: seen.bytes, partial: seen.blindRecords > 0 || seen.floorUnknown } : { records: 0, bytes: 0, partial: false }
}

/**
 * True when {@link skipStatsFor} answers a floor rather than a count, i.e. a gap was booked blind or a
 * probe could not read the byte near a booked record. Both mean the same thing to a reader: the figure is
 * what could be proved, not what is there.
 */
export function skipIsFloor(file: string | null | undefined): boolean {
  return skipStatsFor(file).partial
}

/**
 * How many unreadable records one {@link readableBoundary} call may step over. The bound is on
 * records, not on re-windows and not on bytes: stepping over a record costs one boundary seek, so a
 * walk crosses a run of them instead of retrying the same window (XTRM-1225 review 6140428814,
 * blocker). A caller that makes several calls inside one read passes what is left of the budget, so
 * one request never funds the bound more than once (XTRM-1225 review 6140806903, item 6). Past the
 * bound the caller keeps its position and the next click continues, so no page ever claims the end
 * of a history that still holds readable rows.
 */
export const MAX_SKIP_RECORDS = 1024

/**
 * The end of the nearest record at or before `end` that one window can hold, stepping back over
 * records too large to be held (each one reported as a skip). Returns 0 when nothing readable is
 * left behind `end`. Every step lands on a record boundary, so a run of N unreadable records costs
 * N boundary seeks rather than N windows.
 */
export interface BoundaryWalk {
  /** The boundary reached: 0 at the file start, `UNREADABLE` when the record below cannot be read. */
  end: number
  /** How many unreadable records this walk stepped over, so a caller can share one budget. */
  walked: number
}

/** {@link readableBoundary} plus the number of records it stepped over, for a shared budget. */
export function walkBoundary(file: string, end: number, limit = MAX_SKIP_RECORDS): BoundaryWalk {
  if (end <= 0) return { end: 0, walked: 0 }
  const width = windowBytes()
  const stat = statOnce(file)
  const identity = `${stat.dev}:${stat.ino}`
  const fd = openSync(file, "r")
  try {
    let position = end
    for (let walked = 0; walked < limit; walked += 1) {
      // `end` is a record boundary, so the record that ends there starts at `recordStart(end - 1)`.
      const start = recordStart(fd, position - 1)
      if (start === UNREADABLE) {
        // The record below is longer than the scan cap: this walk cannot see past it, so it says so
        // instead of answering the file start and letting the caller claim a clean end of history
        // (XTRM-1225 review 6140806903, item 5).
        reportSkip(file, UNREADABLE, position, position, identity)
        return { end: UNREADABLE, walked: walked + 1 }
      }
      if (position - start <= width) return { end: position, walked }
      reportSkip(file, start, position, end, identity)
      position = start
      if (position <= 0) return { end: 0, walked: walked + 1 }
    }
    // Bound reached: answer the boundary already walked to. The caller reads from there and keeps a
    // cursor below it, so the next click continues instead of the page claiming the end.
    return { end: position, walked: limit }
  } finally {
    closeSync(fd)
  }
}

/** The boundary {@link walkBoundary} reached, without the count. */
export function readableBoundary(file: string, end: number, limit = MAX_SKIP_RECORDS): number {
  return walkBoundary(file, end, limit).end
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
    /** Byte before which this window's leading partial record starts, and where that record ends. */
    let leading: number | null = null
    let leadingUnknown = false
    let leadingEnd = 0
    if (prefix && data[0] !== 10) {
      const nl = data.indexOf(10, i)
      if (nl < 0) {
        // One record covers this whole window, and every other window of the same width: it is
        // unreachable, not merely slow. Say where it starts and ends so the caller can step over it
        // instead of stalling on a window that can never contain a record (XTRM-1225 review, B1).
        const stat = fstatSync(fd)
        const recordAt = recordStart(fd, start)
        const recordAfter = recordEnd(fd, start, stat.size)
        const identity = `${stat.dev}:${stat.ino}`
        // A record still being written is retried on the next poll, so it is not reported: booking it
        // would print a lower bound on a chunk that later holds the whole record (item 5 of this
        // review, above). Only a complete record longer than a window is unreachable for good.
        if (!terminated(fd, stat.size)) {
          return {
            start: recordAt === UNREADABLE ? 0 : recordAt,
            offset: recordAfter,
            open: unfinished(fd, end, recordAt),
          }
        }
        if (recordAt === UNREADABLE) {
          // Above the scan cap there is no record start to step to: count the record without claiming
          // any span, because a claimed span would dedupe a readable record inside it (XTRM-1225
          // review 6140806903, B1 / XTRM-1240).
          return { start: 0, offset: recordAfter, skipped: reportSkip(file, UNREADABLE, recordAfter, recordAfter, identity) }
        }
        return { start: recordAt, offset: recordAfter, skipped: reportSkip(file, recordAt, recordAfter, recordAfter, identity) }
      }
      const leadingStart = recordStart(fd, start)
      // Keep the sentinel: a record whose start is beyond the scan cap is unmeasurable, and calling it
      // 0 would book the whole prefix of the file as its length (XTRM-1225 review 6140806903, B1).
      leadingUnknown = leadingStart === UNREADABLE
      leading = leadingUnknown ? 0 : leadingStart
      leadingEnd = start + nl + 1 - prefix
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
    if (leading === null) {
      return { start: first, offset, open: unfinished(fd, end, offset) }
    }
    // The record this window began in is longer than a window, so no window can hold it, whichever
    // side of the cut it lands on. Report it on both paths: the tail is the common mid-file case,
    // and a tail page that silently drops it is the defect SUCCESS(1) forbids (XTRM-1225 seconder).
    const stat = fstatSync(fd)
    // Only a COMPLETE record longer than a window is unreachable for good. A record still being
    // written is retried on the next poll, so reporting it would leave a lower bound printed on a
    // chunk that later holds the whole record (XTRM-1225 review 6140806903, item 5).
    const sized = leadingUnknown || leadingEnd - leading > windowBytes()
    const oversized = sized && terminated(fd, stat.size)
    // The coverage upper bound is the record the read accounted, not the window edge: claiming the
    // window would dedupe a second oversized record inside it and lose that record (XTRM-1225 review
    // 6140806903, item 1). An unmeasurable start passes the sentinel, so the accounting counts the
    // record and books a floor instead of claiming a span it never measured (B1 / XTRM-1240).
    const skipped = oversized ? reportSkip(file, leadingUnknown ? UNREADABLE : leading, leadingEnd, leadingEnd, `${stat.dev}:${stat.ino}`) : undefined
    if (!visited) {
      // Nothing readable here: return the record's own start, never the window edge, or the caller's
      // history cursor lands mid-record and the next window is the same unreachable one.
      return { start: leading, offset, skipped, open: unfinished(fd, end, offset) }
    }
    return { start: first, offset, skipped, open: unfinished(fd, end, offset) }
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
   * Read from byte 0 whatever the window size. Used by exactly one surface: the activation detail an
   * operator opens on demand (`activationEvents`), which must not drop rows. It is charged to the
   * same ledger, so retention stays bounded; it is never used by a discovery poll, where a window
   * that does not fit the budget would be re-parsed from byte 0 on every pass (XTRM-1225 seconder,
   * finding 2).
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
  const known = skipsByFile.get(file)
  // Identity and size both come from the file's own account, not from a retained chunk, so a file
  // replaced or truncated while its chunk was evicted is still noticed (XTRM-1225 round 12, items 2
  // and 3: the reset used to sit inside `chunk &&`, so `dropTranscript` left the old account behind).
  if (known?.identity && known.identity !== identity) resetSkips(file)
  else if (known && accountIsStale(known, file, stat)) resetSkips(file)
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
  // An open tail keeps the chunk re-readable: the next pass has to look at the same size twice before
  // it can call an unfinished record final (XTRM-1225 review 6140806903, item 5).
  if (chunk.size !== -1 && (positioned || unchanged) && chunk.tailOpen === undefined) return chunk
  const initial = chunk.size === -1
  let visited = 0
  const visit = (record: Record<string, unknown>, source: SourceRecord) => {
    visited += 1
    ingest(chunk!.state, record, source)
  }
  let read = readRecords(file, chunk.offset, end, visit)
  // The retarget read below ends before the file's tail, so it cannot see an unfinished record: carry
  // the first read's answer, or a torn tail would be forgotten the moment the window steps back.
  const open = read.open
  // A window that stepped over a record is a partial view of the file, and the row that reads it
  // must say so. Keep the marker for the chunk's lifetime: an EOF-dropped record leaves
  // `range.start` at 0, so the row cannot re-derive this from the window edge (XTRM-1225 review
  // 6140806903, major 1).
  // First skip wins for the chunk's lifetime: the retarget read below starts at an earlier range and
  // drops nothing, which must not unmark the record this chunk already stepped over. An unterminated
  // record is never reported, so a chunk cannot be marked for a record that is still being written.
  chunk.skipped ??= read.skipped
  // A tail window that lands inside one record can never render it. End the window at that record
  // and read the messages before it, so a file with rows never renders as an empty thread; the
  // skipped record is reported instead of disappearing (XTRM-1225 review, B1).
  if (initial && !positioned) {
    // Step back by RECORD boundary, over records no window can hold, until the window ends on a
    // record that fits: a run of 40 unreadable records costs 40 boundary seeks, not 40 windows, and
    // the readable rows behind the run stay reachable (XTRM-1225 review 6140428814, blocker).
    // The budget passed down counts ITERATIONS here, not records stepped: `walked` bounds this loop,
    // and the shared budget that limits how many records one request walks is applied by the backfill
    // walk in `thread-cache`. Sharing it here too would cost a second counter that the loop does not
    // need, so the asymmetry is deliberate (XTRM-1225 review 6141790232).
    for (let walked = 0; walked < MAX_SKIP_RECORDS && visited === 0; walked += 1) {
      const edge = read.skipped && read.skipped.start > 0 ? read.skipped.start : read.start < end ? read.start : 0
      const tailEnd = edge > 0 ? readableBoundary(file, edge, MAX_SKIP_RECORDS - walked) : 0
      if (tailEnd <= 0) break
      const tailStart = Math.max(0, tailEnd - width)
      chunk.nominalStart = tailStart
      chunk.range = { start: tailStart, end: tailEnd }
      chunk.offset = tailStart
      read = readRecords(file, tailStart, tailEnd, visit)
      chunk.skipped ??= read.skipped
    }
  }
  if (initial) {
    // If the entire slice is inside one oversized line, make progress without reading that line.
    chunk.previousEnd = read.start === end ? chunk.nominalStart : read.start
    chunk.range.start = read.start
  } else if (chunk.range.start === chunk.offset && chunk.previousEnd === chunk.nominalStart) {
    chunk.previousEnd = read.start === end ? chunk.nominalStart : read.start
    chunk.range.start = read.start
  }
  // A record still being written is retried, never reported: booking it would print a lower bound on a
  // chunk that later holds the whole record. Once the file has stopped growing across two reads, that
  // record is final — a process died mid-write — and a record no window can hold must be named rather
  // than swallowed (XTRM-1225 review 6140806903, item 5).
  if (chunk.tailOpen !== undefined && chunk.tailSize === stat.size) {
    const at = chunk.tailOpen
    // The record is measured here: its start is known and the file end is known, so the length is real
    // unless the start could not be found at all — the sentinel above — which the accounting books as
    // a floor. Report unconditionally: a chunk that already carries a skip (from an oversized record
    // it stepped over) must still have this final record counted. The coverage watermarks inside
    // `reportSkip` are what stop one record being counted twice, which is their job.
    const tailSkip = reportSkip(file, at, stat.size, stat.size, identity)
    chunk.skipped ??= tailSkip
    chunk.tailOpen = undefined
    chunk.tailSize = undefined
  } else if (open !== undefined) {
    chunk.tailOpen = open
    chunk.tailSize = stat.size
  } else {
    chunk.tailOpen = undefined
    chunk.tailSize = undefined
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
