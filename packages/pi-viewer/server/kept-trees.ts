// The trees a stopped close kept (stopped-not-removed, CORE-2841): Retry close releases exactly this path,
// and the record outlives a viewer server restart (XTRM-1179, design note XTRM-1078 §5.4). The file is
// ~/.xtrm/state/pi-viewer/kept-trees.json; PI_VIEWER_KEPT_TREES_FILE overrides it for tests and private gates.
//
// A record is keyed by pane id and holds the pane process id release left after its respawn. It is dropped
// once the tree is gone, and an unreadable file is not fatal: reader and writer log and carry on.
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

import type { ReleaseBlocker } from "./worktree.ts"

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

function read(file: string): Map<string, KeptTree> {
  const map = new Map<string, KeptTree>()
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(`[pi-viewer] kept trees unreadable (${file}):`, error instanceof Error ? error.message : error)
    }
    return map
  }
  if (typeof parsed !== "object" || parsed === null) return map
  const body = parsed as { version?: unknown; trees?: unknown }
  if (body.version !== VERSION || typeof body.trees !== "object" || body.trees === null) {
    console.warn(`[pi-viewer] kept trees file has another shape (${file}); starting empty`)
    return map
  }
  for (const [paneId, value] of Object.entries(body.trees as Record<string, unknown>)) {
    if (!/^%\d+$/.test(paneId)) continue
    const record = normalize(value)
    if (!record) continue
    // Dropped once the tree is gone: a record can never release a path that is not there.
    if (!existsSync(record.worktree)) continue
    map.set(paneId, record)
  }
  return map
}

function load(): Map<string, KeptTree> {
  cache ??= read(keptTreesFile())
  return cache
}

/** Atomic enough for one viewer process: write a sibling temp file, then rename over the record file. */
function save(map: Map<string, KeptTree>): void {
  const file = keptTreesFile()
  try {
    mkdirSync(dirname(file), { recursive: true })
    const trees = Object.fromEntries(map)
    const tmp = `${file}.${process.pid}.tmp`
    writeFileSync(tmp, `${JSON.stringify({ version: VERSION, trees }, null, 2)}\n`, "utf8")
    renameSync(tmp, file)
  } catch (error) {
    console.warn(`[pi-viewer] kept trees write failed (${file}):`, error instanceof Error ? error.message : error)
  }
}

/** The record for a pane, if any. Existence of its tree is the caller's check, so it can say why it dropped it. */
export function keptTree(paneId: string): KeptTree | null {
  return load().get(paneId) ?? null
}

/** Records a kept tree for a pane, newest last, and evicts the oldest beyond KEPT_TREES_MAX. */
export function recordKeptTree(paneId: string, record: KeptTree): void {
  const map = load()
  map.delete(paneId)
  map.set(paneId, record)
  while (map.size > KEPT_TREES_MAX) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
  save(map)
}

export function dropKeptTree(paneId: string): void {
  const map = load()
  if (map.delete(paneId)) save(map)
}

/** Test seam: forget the in-memory copy, so the next read comes from the file (a viewer restart). */
export function clearKeptTreeCache(): void {
  cache = null
}

/** Test seam: forget every record and remove the file, so no test or gate sees another run's state. */
export function resetKeptTrees(): void {
  const file = keptTreesFile()
  cache = new Map()
  try {
    unlinkSync(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(`[pi-viewer] kept trees reset failed (${file}):`, error instanceof Error ? error.message : error)
    }
  }
}
