// The trees a stopped close kept (stopped-not-removed, CORE-2841): Retry close releases exactly this path,
// and the record outlives a viewer server restart (XTRM-1179, design note XTRM-1078 §5.4). The file is
// ~/.xtrm/state/pi-viewer/kept-trees.json; PI_VIEWER_KEPT_TREES_FILE overrides it for tests and private gates.
// The path and the variable keep their pre-rename names (XTRM-1219): a record written before the package
// was renamed to threads still names the tree a Retry close must release.
//
// A record is keyed by pane id and holds the pane process id release left after its respawn. It is dropped
// once the tree is gone or is no longer a linked worktree, and an unreadable file is not fatal: reader and
// writer log and carry on. Two viewers can still race on the file: each write re-reads it, but the last
// writer wins for a pane both changed at the same moment (§5.4). The file is 0600.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

import { GIT_DIRS_ARGV, isLinkedWorktree, type ReleaseBlocker } from "./worktree.ts"

export interface KeptTree {
  /** The tree release kept; the only path a Retry close ever releases. */
  worktree: string
  /** The main checkout release runs from (never the tree, never the pane's new one). */
  root: string
  /** The pane process release left after its respawn; null when the pane list could not be read. */
  pid: number | null
  /** Release's own reason for the stop; the dialog shows it verbatim. */
  detail: string
  blockers: ReleaseBlocker[]
  /** When the record was made (ISO 8601). */
  at: string
}

/** At most this many kept trees are remembered; the oldest is dropped first. */
export const KEPT_TREES_MAX = 64

const VERSION = 1

export function keptTreesFile(env: Readonly<Record<string, string | undefined>> = process.env): string {
  return env.PI_VIEWER_KEPT_TREES_FILE?.trim() || join(homedir(), ".xtrm", "state", "pi-viewer", "kept-trees.json")
}

let cache: Map<string, KeptTree> | null = null
/** Panes whose record this process removed since the last write; a re-read must not resurrect them. */
const dropped = new Set<string>()

/** A record from the file, bounded and typed; anything else is skipped. */
function normalize(value: unknown): KeptTree | null {
  if (typeof value !== "object" || value === null) return null
  const v = value as Record<string, unknown>
  const worktree = typeof v.worktree === "string" && v.worktree.startsWith("/") ? v.worktree : null
  const root = typeof v.root === "string" && v.root.startsWith("/") ? v.root : null
  if (!worktree || !root) return null
  if (!(v.pid === null || (typeof v.pid === "number" && Number.isInteger(v.pid) && v.pid > 0))) return null
  if (typeof v.detail !== "string" || typeof v.at !== "string") return null
  if (!Array.isArray(v.blockers)) return null
  const blockers: ReleaseBlocker[] = []
  for (const entry of v.blockers) {
    if (typeof entry !== "object" || entry === null) return null
    const b = entry as Record<string, unknown>
    if (typeof b.kind !== "string" || typeof b.detail !== "string" || !Array.isArray(b.paths)) return null
    blockers.push({
      kind: b.kind.slice(0, 60),
      detail: b.detail.slice(0, 600),
      paths: b.paths.filter((p): p is string => typeof p === "string").slice(0, 50),
    })
  }
  return { worktree, root, pid: v.pid as number | null, detail: v.detail.slice(0, 600), blockers: blockers.slice(0, 20), at: v.at.slice(0, 40) }
}

/** The file's records as they are, without the tree check: reads, and the re-read before every write. */
function readRows(file: string): Map<string, KeptTree> {
  const map = new Map<string, KeptTree>()
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(`[threads] kept trees unreadable (${file}):`, error instanceof Error ? error.message : error)
    }
    return map
  }
  if (typeof parsed !== "object" || parsed === null) return map
  const body = parsed as { version?: unknown; trees?: unknown }
  if (body.version !== VERSION || typeof body.trees !== "object" || body.trees === null) {
    console.warn(`[threads] kept trees file has another shape (${file}); starting empty`)
    return map
  }
  for (const [paneId, value] of Object.entries(body.trees as Record<string, unknown>)) {
    if (!/^%\d+$/.test(paneId)) continue
    const record = normalize(value)
    if (record) map.set(paneId, record)
  }
  return map
}

/**
 * Whether the record can still be acted on: the tree exists and git reports it as a linked worktree. `null`
 * means git could not run, so the record is kept (a missing git binary is not a dead tree). Tests replace it.
 */
function defaultLinkedTree(worktree: string, timeoutMs: number): boolean | null {
  if (!existsSync(worktree)) return false
  try {
    const out = execFileSync("git", ["-C", worktree, ...GIT_DIRS_ARGV], { encoding: "utf8", timeout: timeoutMs, stdio: ["ignore", "pipe", "ignore"] })
    return isLinkedWorktree(out)
  } catch (error) {
    const failed = error as { status?: unknown; stdout?: unknown }
    if (typeof failed.status === "number" && typeof failed.stdout === "string") return isLinkedWorktree(failed.stdout)
    return null
  }
}

let linkedTree: (worktree: string, timeoutMs: number) => boolean | null = defaultLinkedTree

/**
 * How long the load may spend on the tree check, in total (#537 review): git runs synchronously here, so a slow or
 * missing git must not block the viewer's event loop. Records it could not reach are kept unjudged; a later retry
 * or status read checks them again (keptVerdict).
 */
const LOAD_CHECK_BUDGET_MS = 250
/** How long one tree check may take, within the load's budget. */
const LOAD_CHECK_ONE_MS = 750

/** Tests replace the load-time tree check (their trees are directories, not git repositories); null restores git. */
export function overrideLinkedTree(next: ((worktree: string, timeoutMs: number) => boolean | null) | null): void {
  linkedTree = next ?? defaultLinkedTree
}

/**
 * Writes the records: re-read the file (another viewer may have written since this process loaded it), keep
 * every row it has, forget the panes this process dropped, and let this process's rows win. Bounded to
 * KEPT_TREES_MAX, oldest `at` first. A sibling temp file with mode 0600, then a rename (XTRM-1179 review).
 */
function flush(map: Map<string, KeptTree>, forget: ReadonlySet<string> = dropped): boolean {
  const file = keptTreesFile()
  try {
    const merged = readRows(file)
    for (const paneId of forget) merged.delete(paneId)
    for (const [paneId, record] of map) {
      merged.delete(paneId)
      merged.set(paneId, record)
    }
    const entries = [...merged.entries()].sort((a, b) => a[1].at.localeCompare(b[1].at))
    while (entries.length > KEPT_TREES_MAX) {
      const [paneId] = entries.shift()!
      merged.delete(paneId)
    }
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    writeFileSync(tmp, `${JSON.stringify({ version: VERSION, trees: Object.fromEntries(entries) }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 })
    renameSync(tmp, file)
    chmodSync(file, 0o600)
    return true
  } catch (error) {
    console.warn(`[threads] kept trees write failed (${file}):`, error instanceof Error ? error.message : error)
    return false
  }
}

/** The file, with the records that can no longer be acted on pruned and the pruned file written back. */
function read(file: string): Map<string, KeptTree> {
  const map = readRows(file)
  const dead = new Set<string>()
  const deadline = Date.now() + LOAD_CHECK_BUDGET_MS
  for (const [paneId, record] of map) {
    const left = deadline - Date.now()
    // The budget is spent: the rest stay unjudged, and the next retry or read of each decides (#537 review).
    if (left <= 0) break
    if (linkedTree(record.worktree, Math.max(1, Math.min(left, LOAD_CHECK_ONE_MS))) === false) {
      map.delete(paneId)
      dead.add(paneId)
    }
  }
  if (dead.size) flush(map, dead)
  return map
}

function load(): Map<string, KeptTree> {
  cache ??= read(keptTreesFile())
  return cache
}

/** The record for a pane, if any. The tree's state is keptVerdict's check, so it can say why it dropped it. */
export function keptTree(paneId: string): KeptTree | null {
  return load().get(paneId) ?? null
}

/** Records a kept tree for a pane, newest last, and evicts the oldest beyond KEPT_TREES_MAX. */
export function recordKeptTree(paneId: string, record: KeptTree): void {
  const map = load()
  dropped.delete(paneId)
  map.delete(paneId)
  map.set(paneId, record)
  while (map.size > KEPT_TREES_MAX) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
  // Pending drops are forgotten only once the file holds them too (#537 review).
  if (flush(map)) dropped.clear()
}

export function dropKeptTree(paneId: string): void {
  const map = load()
  if (!map.delete(paneId)) return
  dropped.add(paneId)
  // The drop is forgotten only once the file holds it: a failed write must not let it come back (#537 review).
  if (flush(map)) dropped.clear()
}

/** Test seam: forget the in-memory copy, so the next read comes from the file (a viewer restart). */
export function clearKeptTreeCache(): void {
  cache = null
}

/** Test seam: forget every record and remove the file, so no test or gate sees another run's state. */
export function resetKeptTrees(): void {
  const file = keptTreesFile()
  cache = new Map()
  dropped.clear()
  try {
    unlinkSync(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(`[threads] kept trees reset failed (${file}):`, error instanceof Error ? error.message : error)
    }
  }
}
