// The console's own cases for the copied functions (packages/xtrm-app/src/shell/search-rank.test.ts),
// ported from vitest to node:test, plus the picker's list and project rules (design note §5.3).
import assert from "node:assert/strict"
import test from "node:test"

import { issueKeyFromQuery, issueStatusId, keyPrefix, pickIssues, projectForRepo, projectForRoot, rankSearch, type IssueRow } from "../src/lib/issue-search.ts"
import { rootOfCommonDir } from "../server/pickers.ts"

const issue = (ref: string, label: string) => ({ label, keys: [ref] })

test("rankSearch finds a match beyond any cap applied to the source", () => {
  const board = Array.from({ length: 15_000 }, (_, n) => issue(`CORE-${n}`, `core task ${n}`))
  board.push(issue("MMD-3752", "Board helper wed04-board-coord"))
  assert.deepEqual(rankSearch(board, "MMD-3752", 40).map((i) => i.keys[0]), ["MMD-3752"])
})

test("rankSearch ranks the exact key above issues that mention it", () => {
  const items = [issue("XTRM-700", "Activation authority (XTRM-690 security pass)"), issue("XTRM-690", "sb serve --stdio")]
  assert.deepEqual(rankSearch(items, "xtrm-690", 10).map((i) => i.keys[0]), ["XTRM-690", "XTRM-700"])
})

test("rankSearch ranks a key prefix and a label prefix above a plain match", () => {
  const items = [issue("A-1", "preserve the serve path"), issue("A-2", "serve over ssh"), issue("SERVE-1", "other")]
  assert.deepEqual(rankSearch(items, "serve", 10).map((i) => i.keys[0]), ["SERVE-1", "A-2", "A-1"])
})

test("rankSearch ranks whole words above matches inside a word", () => {
  const items = [issue("A-1", "preserve gate classes"), issue("A-2", "sb serve --stdio over ssh")]
  assert.deepEqual(rankSearch(items, "serve", 10).map((i) => i.keys[0]), ["A-2", "A-1"])
})

test("rankSearch requires every token and ignores text outside label and keys", () => {
  const items = [{ label: "console dark palette", keys: ["X-1"], hint: "open" }, { label: "console light", keys: ["X-2"] }]
  assert.equal(rankSearch(items, "console dark", 10).length, 1)
  assert.equal(rankSearch(items, "open", 10).length, 0)
})

test("rankSearch returns the first items unranked for an empty query", () => {
  assert.equal(rankSearch([issue("A-1", "a"), issue("A-2", "b")], "  ", 1).length, 1)
})

test("issueKeyFromQuery accepts keys from any project, case-insensitive, with child segments", () => {
  assert.equal(issueKeyFromQuery(" mmd-3752 "), "MMD-3752")
  assert.equal(issueKeyFromQuery("XTRM-424.5.1"), "XTRM-424.5.1")
})

test("issueKeyFromQuery rejects free text", () => {
  assert.equal(issueKeyFromQuery("serve"), null)
  assert.equal(issueKeyFromQuery("MMD 3752"), null)
})

const row = (ref: string, over: Partial<IssueRow> = {}): IssueRow => ({ ref, title: `title ${ref}`, lifecycle: "open", readiness: "draft", dispatchable: false, claim: "none", blockedBy: [], parentRef: null, ...over })

test("issueStatusId follows Substrate's order", () => {
  assert.equal(issueStatusId(row("A-1", { lifecycle: "done", readiness: "ready" })), "done")
  assert.equal(issueStatusId(row("A-1", { readiness: "deferred" })), "deferred")
  assert.equal(issueStatusId(row("A-1", { readiness: "claimed", blockedBy: ["A-2"] })), "in_progress")
  assert.equal(issueStatusId(row("A-1", { blockedBy: ["A-2"], dispatchable: true })), "blocked")
  assert.equal(issueStatusId(row("A-1", { dispatchable: true })), "ready")
  assert.equal(issueStatusId(row("A-1")), "open")
})

test("an empty query lists ready, then in-progress issues, not the whole board", () => {
  const rows = [row("A-1"), row("A-2", { readiness: "claimed" }), row("A-3", { readiness: "ready" }), row("A-4", { lifecycle: "done" })]
  assert.deepEqual(pickIssues(rows, "").map((r) => r.ref), ["A-3", "A-2"])
})

test("a query ranks the whole board and caps after ranking", () => {
  const rows = Array.from({ length: 600 }, (_, n) => row(`A-${n}`))
  assert.deepEqual(pickIssues(rows, "A-599").map((r) => r.ref), ["A-599"])
  assert.equal(pickIssues(rows, "title", 50).length, 50)
})

test("projectForRepo: exact git root first, then basename, then project name", () => {
  const projects = [
    { id: "prj_a", prefix: "A", name: "alpha", gitRoots: ["/home/u/dev/xtrm"] },
    { id: "prj_b", prefix: "B", name: "beta", gitRoots: ["/other/xtrm"] },
    { id: "prj_c", prefix: "C", name: "console", gitRoots: [] },
  ]
  assert.equal(projectForRepo(projects, { name: "xtrm", root: "/other/xtrm" })?.id, "prj_b")
  assert.equal(projectForRepo(projects, { name: "xtrm" })?.id, "prj_a")
  assert.equal(projectForRepo(projects, { name: "console", root: "/x/console" })?.id, "prj_c")
  assert.equal(projectForRepo(projects, { name: "nothing" }), null)
})

test("keyPrefix reads a key's project prefix", () => {
  assert.equal(keyPrefix("xtrm-1078"), "XTRM")
})

test("a worktree cwd resolves to its main checkout, and so to its project (#529 review finding 3)", () => {
  const projects = [{ id: "prj_xtrm", prefix: "XTRM", name: "xtrm", gitRoots: ["/home/u/dev/xtrm"] }, { id: "prj_other", prefix: "O", name: "other", gitRoots: ["/home/u/dev/other"] }]
  // git -C /home/u/dev/xtrm/.xtrm/worktrees/xtrm-xt-claude-x rev-parse --git-common-dir prints the main .git.
  const root = rootOfCommonDir("/home/u/dev/xtrm/.git")
  assert.equal(root, "/home/u/dev/xtrm")
  assert.equal(projectForRoot(projects, root)?.id, "prj_xtrm")
  // The worktree path itself never matches: that is why the draft resolves the root first.
  assert.equal(projectForRepo(projects, { name: "xtrm-xt-claude-x", root: "/home/u/dev/xtrm/.xtrm/worktrees/xtrm-xt-claude-x" }), null)
})

test("projectForRepo keeps the console's rule when no root is given", () => {
  assert.equal(projectForRepo([{ id: "prj_a", prefix: "A", name: "alpha", gitRoots: ["/x/alpha"] }], { name: "alpha" })?.id, "prj_a")
})
