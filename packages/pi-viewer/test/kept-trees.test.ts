/**
 * server/kept-trees.ts: the record of trees a stopped close kept (XTRM-1179, design note XTRM-1078 §5.4).
 * The file is the deliverable here: it must survive a viewer restart, stay keyed by pane id and pane pid,
 * and stay bounded. The routes' use of it is covered in test/worktree.test.ts.
 */
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

const scratch = mkdtempSync(join(tmpdir(), "pi-viewer-kept-"))
process.env.PI_VIEWER_KEPT_TREES_FILE = join(scratch, "state", "kept-trees.json")
const store = await import("../server/kept-trees.ts")
// These trees are plain directories: the load-time check is the seam, not real git.
store.overrideLinkedTree((path) => existsSync(path))

function tree(name: string): string {
  const path = join(scratch, name)
  mkdirSync(path, { recursive: true })
  return path
}

function record(name: string, pid: number | null = 100): import("../server/kept-trees.ts").KeptTree {
  return {
    worktree: tree(name),
    root: scratch,
    pid,
    detail: `agent stopped, tree kept: ${name}`,
    blockers: [{ kind: "held-by-process", detail: "pids 1 have a working directory inside", paths: [] }],
    at: "2026-11-29T00:00:00.000Z",
  }
}

test("a record round-trips through the file and is keyed by pane", () => {
  store.resetKeptTrees()
  store.recordKeptTree("%7", record("a"))
  store.clearKeptTreeCache()
  const read = store.keptTree("%7")
  assert.equal(read?.worktree, join(scratch, "a"))
  assert.equal(read?.root, scratch)
  assert.equal(read?.pid, 100)
  assert.equal(read?.blockers[0]?.kind, "held-by-process")
  const saved = JSON.parse(readFileSync(process.env.PI_VIEWER_KEPT_TREES_FILE!, "utf8"))
  assert.equal(saved.version, 1)
  assert.equal(saved.trees["%7"].worktree, join(scratch, "a"))
  store.dropKeptTree("%7")
  assert.equal(store.keptTree("%7"), null)
})

test("at most 64 kept trees: the 65th drops the oldest, and re-recording a pane makes it newest", () => {
  store.resetKeptTrees()
  for (let i = 1; i <= store.KEPT_TREES_MAX + 1; i += 1) store.recordKeptTree(`%${i}`, record(`t${i}`, i))
  assert.equal(store.keptTree("%1"), null, "the oldest is dropped first")
  assert.ok(store.keptTree("%2"))
  assert.ok(store.keptTree(`%${store.KEPT_TREES_MAX + 1}`))
  const saved = JSON.parse(readFileSync(process.env.PI_VIEWER_KEPT_TREES_FILE!, "utf8"))
  assert.equal(Object.keys(saved.trees).length, store.KEPT_TREES_MAX)
  assert.equal(Object.keys(saved.trees)[0], "%2")
  store.recordKeptTree("%2", record("t2-again", 2))
  store.recordKeptTree("%999", record("t999", 999))
  assert.ok(store.keptTree("%2"), "a re-recorded pane is newest")
  assert.equal(store.keptTree("%3"), null, "the next oldest is dropped")
})

test("a dead record is pruned at load and written back: tree gone, or no longer a linked worktree", () => {
  store.resetKeptTrees()
  store.recordKeptTree("%7", record("gone"))
  store.recordKeptTree("%8", record("unlinked"))
  rmdirSync(join(scratch, "gone"))
  // The unlinked tree still exists, but git would not call it a linked worktree (#537 review).
  store.overrideLinkedTree((path) => existsSync(path) && !path.endsWith("/unlinked"))
  store.clearKeptTreeCache()
  assert.equal(store.keptTree("%7"), null, "a tree that is gone can never be released")
  assert.equal(store.keptTree("%8"), null, "a tree that is no longer a linked worktree is dropped too")
  const pruned = JSON.parse(readFileSync(process.env.PI_VIEWER_KEPT_TREES_FILE!, "utf8"))
  assert.deepEqual(Object.keys(pruned.trees), [], "the pruned file is written back, not only the memory")
  store.overrideLinkedTree((path) => existsSync(path))
  // A record whose tree git could not judge (git itself missing) is kept.
  store.recordKeptTree("%9", record("maybe"))
  store.overrideLinkedTree(() => null)
  store.clearKeptTreeCache()
  assert.ok(store.keptTree("%9"), "an unknown tree check is not a dead tree")
  store.overrideLinkedTree((path) => existsSync(path))
})

test("the file is 0600 and written atomically: no temp file is left behind", () => {
  store.resetKeptTrees()
  store.recordKeptTree("%7", record("mode"))
  const file = process.env.PI_VIEWER_KEPT_TREES_FILE!
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.equal(readdirSync(scratch, { recursive: true }).filter((name) => String(name).endsWith(".tmp")).length, 0)
})

test("a write re-reads the file: another viewer's records are kept, and this process's dropped ones are not", () => {
  store.resetKeptTrees()
  store.recordKeptTree("%7", record("mine"))
  const file = process.env.PI_VIEWER_KEPT_TREES_FILE!
  // A second viewer writes its own record while this process still holds its copy in memory.
  const onDisk = JSON.parse(readFileSync(file, "utf8"))
  onDisk.trees["%9"] = record("theirs")
  writeFileSync(file, JSON.stringify(onDisk))
  store.recordKeptTree("%8", record("later"))
  const merged = JSON.parse(readFileSync(file, "utf8"))
  assert.ok(merged.trees["%9"], "the other viewer's record survives this process's write")
  assert.ok(merged.trees["%7"], "this process's earlier record is rewritten from memory")
  assert.ok(merged.trees["%8"])
  // A drop survives the re-read: the record is not resurrected from disk.
  store.dropKeptTree("%7")
  assert.equal(JSON.parse(readFileSync(file, "utf8")).trees["%7"], undefined)
  store.clearKeptTreeCache()
  assert.equal(store.keptTree("%7"), null)
})

test("a failed write keeps the drop pending, so the record cannot come back", () => {
  store.resetKeptTrees()
  store.recordKeptTree("%7", record("kept"))
  const file = process.env.PI_VIEWER_KEPT_TREES_FILE!
  // A file where the store wants its directory makes the write fail.
  const blocked = join(scratch, "blocked")
  writeFileSync(blocked, "not a directory")
  process.env.PI_VIEWER_KEPT_TREES_FILE = join(blocked, "kept-trees.json")
  store.dropKeptTree("%7")
  assert.equal(store.keptTree("%7"), null, "the memory has forgotten it")
  process.env.PI_VIEWER_KEPT_TREES_FILE = file
  // The next successful write still removes it from the file, because the drop stays pending.
  store.recordKeptTree("%8", record("b"))
  assert.equal(JSON.parse(readFileSync(file, "utf8")).trees["%7"], undefined, "the failed drop is retried on the next write")
})

test("the load's tree check is bounded: once its budget is spent, later records stay unjudged", () => {
  store.resetKeptTrees()
  store.overrideLinkedTree(() => true)
  store.recordKeptTree("%1", record("a"))
  store.recordKeptTree("%2", record("b"))
  const seen: string[] = []
  store.overrideLinkedTree((path) => {
    seen.push(path)
    const end = Date.now() + 300
    while (Date.now() < end) {
      // spend the whole load budget on the first record
    }
    return true
  })
  store.clearKeptTreeCache()
  assert.equal(store.keptTree("%1")?.worktree, join(scratch, "a"))
  assert.equal(seen.length, 1, "the second record is not checked: the budget is spent")
  assert.ok(store.keptTree("%2"), "an unjudged record is kept for the next retry or read to check")
  store.overrideLinkedTree((path) => existsSync(path))
})

test("an unreadable file starts empty, and the next write replaces it", () => {
  store.resetKeptTrees()
  writeFileSync(process.env.PI_VIEWER_KEPT_TREES_FILE!, "{not json")
  store.clearKeptTreeCache()
  assert.equal(store.keptTree("%7"), null)
  store.recordKeptTree("%8", record("b"))
  assert.ok(store.keptTree("%8"), "the writer replaces an unreadable file")
  assert.equal(JSON.parse(readFileSync(process.env.PI_VIEWER_KEPT_TREES_FILE!, "utf8")).version, 1)
})
