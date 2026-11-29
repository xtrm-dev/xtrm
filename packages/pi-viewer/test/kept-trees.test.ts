/**
 * server/kept-trees.ts: the record of trees a stopped close kept (XTRM-1179, design note XTRM-1078 §5.4).
 * The file is the deliverable here: it must survive a viewer restart, stay keyed by pane id and pane pid,
 * and stay bounded. The routes' use of it is covered in test/worktree.test.ts.
 */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

const scratch = mkdtempSync(join(tmpdir(), "pi-viewer-kept-"))
process.env.PI_VIEWER_KEPT_TREES_FILE = join(scratch, "state", "kept-trees.json")
const store = await import("../server/kept-trees.ts")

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

test("a record whose tree is gone is not loaded after a restart; an unreadable file starts empty", () => {
  store.resetKeptTrees()
  store.recordKeptTree("%7", record("gone"))
  rmdirSync(join(scratch, "gone"))
  store.clearKeptTreeCache()
  assert.equal(store.keptTree("%7"), null, "the tree is gone: the record can never release it")
  writeFileSync(process.env.PI_VIEWER_KEPT_TREES_FILE!, "{not json")
  store.clearKeptTreeCache()
  assert.equal(store.keptTree("%7"), null)
  store.recordKeptTree("%8", record("b"))
  assert.ok(store.keptTree("%8"), "the writer replaces an unreadable file")
})
