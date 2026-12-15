/**
 * GET /api/worktree-status and POST /api/worktree-action (XTRM-1172, design note XTRM-1078 §3.5, §5.4, §6).
 * The parsers and planners are pure; the routes run with recording git, tmux and release runners, so no git
 * write, no tmux and no xt is ever started here.
 */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, symlinkSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import test from "node:test"

const scratch = mkdtempSync(join(tmpdir(), "threads-worktree-"))
process.env.PI_VIEWER_AUDIT_FILE = join(scratch, "actions.jsonl")
// The kept-tree records never touch the real ~/.xtrm/state (XTRM-1179).
process.env.PI_VIEWER_KEPT_TREES_FILE = join(scratch, "kept-trees.json")
// Every tmux call of the routes goes to a recording runner; the socket names nothing, so a stray call fails.
process.env.PI_VIEWER_TMUX_SOCKET = join(scratch, "no-server.sock")

const api = await import("../server/api.ts")
const { handleApi, overrideMoveTmux, overrideReleaseRunner, overrideWorktreeGit, overrideWriteDiscovery, resetKeptTrees, seedDiscovery } = api
const { clearKeptTreeCache, overrideLinkedTree, recordKeptTree } = await import("../server/kept-trees.ts")
const { overridePickerRun } = await import("../server/pickers.ts")
const wt = await import("../server/worktree.ts")
const { closeBlocked, closesPaneFlag, defaultCommitMessage, editsBlocked, notPushedText, stoppedPaneNote } = await import("../src/shared/worktree.ts")

const Z = (...records: string[]) => records.join("\0") + "\0"
const DIRTY = Z(
  "# branch.oid 1111111111111111111111111111111111111111",
  "# branch.head xt/a3",
  "# branch.upstream origin/xt/a3",
  "# branch.ab +1 -0",
  "1 .M N... 100644 100644 100644 aaaa aaaa src/with space.ts",
  "1 A. N... 000000 100644 100644 0000 bbbb new.ts",
  "1 D. N... 100644 000000 000000 cccc 0000 gone.ts",
  "2 R. N... 100644 100644 100644 dddd dddd R100 renamed.ts",
  "old.ts",
  "? scratch.png",
  "! ignored.log",
)
const CLEAN = Z("# branch.oid 1111", "# branch.head xt/a3", "# branch.upstream origin/xt/a3", "# branch.ab +0 -0")

test("parseStatus reads porcelain v2 -z: branch, upstream, ahead, glyphs, a rename's source, untracked; ignored left out", () => {
  const s = wt.parseStatus(DIRTY)
  assert.equal(s.branch, "xt/a3")
  assert.equal(s.upstream, "origin/xt/a3")
  assert.equal(s.aheadOfUpstream, 1)
  assert.deepEqual(s.files, [
    { path: "src/with space.ts", glyph: "M", tracked: true },
    { path: "new.ts", glyph: "A", tracked: true },
    { path: "gone.ts", glyph: "D", tracked: true },
    { path: "renamed.ts", glyph: "R", origPath: "old.ts", tracked: true },
    { path: "scratch.png", glyph: "??", tracked: false },
  ])
  const detached = wt.parseStatus(Z("# branch.oid 1", "# branch.head (detached)"))
  assert.equal(detached.branch, null)
  assert.equal(detached.upstream, null)
  assert.equal(detached.aheadOfUpstream, null)
})

test("the status read lists untracked files one by one, and every git call reads pathspecs literally", () => {
  assert.deepEqual([...wt.STATUS_ARGV], ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"])
  assert.deepEqual(wt.gitArgv("/r/.xtrm/worktrees/a", ["add", "-A"]), ["--literal-pathspecs", "-C", "/r/.xtrm/worktrees/a", "add", "-A"])
})

test("parseHidden reads the index flags git hides a path behind: S is skip-worktree, a lowercase flag is assume-unchanged", () => {
  assert.deepEqual(wt.parseHidden("S .specialists/user/x.json\0h local.cfg\0H tracked.ts\0M unmerged.ts\0"), [
    { path: ".specialists/user/x.json", flag: "skip-worktree" },
    { path: "local.cfg", flag: "assume-unchanged" },
  ])
  assert.deepEqual(wt.parseHidden(""), [])
  assert.deepEqual([...wt.HIDDEN_ARGV], ["ls-files", "-v", "-z"])
})

test("unhide clears exactly the flags a fresh read found, one argv call per flag", () => {
  const hidden = [
    { path: ".specialists/user/x.json", flag: "skip-worktree" as const },
    { path: "local.cfg", flag: "assume-unchanged" as const },
  ]
  assert.deepEqual(wt.unhideSteps(hidden, [".specialists/user/x.json", "local.cfg"]), {
    ok: true,
    steps: [
      ["update-index", "--no-skip-worktree", "--", ".specialists/user/x.json"],
      ["update-index", "--no-assume-unchanged", "--", "local.cfg"],
    ],
  })
  assert.deepEqual(wt.unhideSteps(hidden, ["local.cfg"]), { ok: true, steps: [["update-index", "--no-assume-unchanged", "--", "local.cfg"]] })
  // A path the fresh read did not find hidden was never hidden, and is refused like a stale discard.
  assert.deepEqual(wt.unhideSteps(hidden, ["not-hidden.ts"]), { ok: false, code: 409, reason: "not-hidden.ts is not hidden in the worktree now; reopen the dialog" })
  for (const plan of [wt.unhideSteps(hidden, hidden.map((e) => e.path))]) {
    assert.ok(plan.ok)
    for (const step of plan.steps) assert.ok(step.includes("--") && step.indexOf("--") < step.length - 1, "never a pathless call")
  }
})

test("not pushed without an upstream: commits not on origin's default refs, else on no remote (release's rule)", () => {
  assert.deepEqual(wt.noUpstreamArgv(["refs/remotes/origin/HEAD", "refs/remotes/origin/main"]), ["rev-list", "--count", "HEAD", "--not", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"])
  assert.deepEqual(wt.noUpstreamArgv([]), ["rev-list", "--count", "HEAD", "--not", "--remotes"])
})

test("parseAction: pane id, action, message and files are validated; unknown keys are refused", () => {
  assert.deepEqual(wt.parseAction({ paneId: "%3", action: "close" }), { paneId: "%3", action: "close" })
  assert.deepEqual(wt.parseAction({ paneId: "%3", action: "commit-push", message: "  XTRM-1: x\n\nbody " }), { paneId: "%3", action: "commit-push", message: "XTRM-1: x\n\nbody" })
  assert.deepEqual(wt.parseAction({ paneId: "%3", action: "discard", files: ["a", "b c"] }), { paneId: "%3", action: "discard", files: ["a", "b c"] })
  assert.deepEqual(wt.parseAction({ paneId: "%3", action: "unhide" }), { paneId: "%3", action: "unhide" })
  const refused: [unknown, RegExp][] = [
    [null, /invalid body/],
    [{ paneId: "3", action: "close" }, /pane id/],
    [{ paneId: "%3;rm", action: "close" }, /pane id/],
    [{ paneId: "%3", action: "release" }, /action must be/],
    [{ paneId: "%3", action: "close", force: true }, /close takes paneId only/],
    [{ paneId: "%3", action: "commit-push" }, /message must be a string/],
    [{ paneId: "%3", action: "commit-push", message: "   " }, /empty/],
    [{ paneId: "%3", action: "commit-push", message: "a\u0000b" }, /control characters/],
    [{ paneId: "%3", action: "commit-push", message: "x".repeat(10_001) }, /too long/],
    [{ paneId: "%3", action: "commit-push", message: "m", files: ["a"] }, /message only/],
    [{ paneId: "%3", action: "discard", files: [] }, /at least one/],
    [{ paneId: "%3", action: "discard", files: "a" }, /at least one/],
    [{ paneId: "%3", action: "discard", files: ["a", "a"] }, /twice/],
    [{ paneId: "%3", action: "discard", files: [""] }, /must be a path/],
    [{ paneId: "%3", action: "discard", files: ["a\u0000b"] }, /must be a path/],
    [{ paneId: "%3", action: "discard", files: ["a"], message: "m" }, /files only/],
    [{ paneId: "%3", action: "unhide", files: ["a"] }, /unhide takes paneId only/],
  ]
  for (const [body, reason] of refused) {
    const result = wt.parseAction(body)
    assert.equal(typeof result, "string", JSON.stringify(body))
    assert.match(result as string, reason, JSON.stringify(body))
  }
})

test("commit and push is three argv calls; a clean tree only pushes; a detached HEAD has nothing to push", () => {
  const dirty = wt.parseStatus(DIRTY)
  assert.deepEqual(wt.commitPushSteps(dirty, "XTRM-1: x"), {
    ok: true,
    steps: [["add", "-A"], ["commit", "-m", "XTRM-1: x"], ["push", "-u", "origin", "xt/a3"]],
  })
  assert.deepEqual(wt.commitPushSteps(wt.parseStatus(CLEAN), "m"), { ok: true, steps: [["push", "-u", "origin", "xt/a3"]] })
  const detached = wt.commitPushSteps({ branch: null, files: [] }, "m")
  assert.equal(detached.ok, false)
  assert.equal(wt.commitPushSteps({ branch: "-x", files: [] }, "m").ok, false)
})

test("discard touches exactly the listed files: tracked ones restored, untracked ones cleaned, a rename's source restored too", () => {
  const dirty = wt.parseStatus(DIRTY)
  assert.deepEqual(wt.discardSteps(dirty, ["src/with space.ts", "renamed.ts", "scratch.png"]), {
    ok: true,
    steps: [
      ["restore", "--staged", "--worktree", "--", "src/with space.ts", "renamed.ts", "old.ts"],
      ["clean", "-f", "--", "scratch.png"],
    ],
  })
  assert.deepEqual(wt.discardSteps(dirty, ["scratch.png"]), { ok: true, steps: [["clean", "-f", "--", "scratch.png"]] })
  const unknown = wt.discardSteps(dirty, ["src/with space.ts", "../etc/passwd"])
  assert.deepEqual(unknown, { ok: false, code: 409, reason: "../etc/passwd is not a change in the worktree now; reopen the dialog" })
  // An ignored file is not a change: it is never cleaned.
  assert.equal(wt.discardSteps(dirty, ["ignored.log"]).ok, false)
  for (const plan of [wt.discardSteps(dirty, ["new.ts"]), wt.discardSteps(dirty, ["scratch.png"])]) {
    assert.ok(plan.ok)
    for (const step of plan.steps) {
      assert.ok(step.includes("--") && step.indexOf("--") < step.length - 1, "never a pathless call")
      assert.ok(!step.includes("-d") && !step.includes("-fd") && !step.includes("-x"), "never clean -d or -x")
    }
  }
})

test("release: the constant xt argv with the confirming actor; the actor keeps release's character set", () => {
  assert.deepEqual(wt.releaseArgv("%7", "pi-viewer:dawid"), ["xt", "worktree", "release", "--pane", "%7", "--confirmed-by", "pi-viewer:dawid"])
  assert.equal(wt.releaseActor("dawid"), "pi-viewer:dawid")
  assert.equal(wt.releaseActor("a b;$(x)"), "pi-viewer:abx")
  assert.equal(wt.releaseActor(""), "pi-viewer:operator")
  assert.ok(!wt.releaseArgv("%7", "pi-viewer:x").includes("--dry-run"), "the app never reads state through release (CORE-2825)")
})

test("readRelease reads the pretty JSON object, else release's last line", () => {
  const json = JSON.stringify({ action: "refused", detail: "held-by-process: pid 42", worktree: "/r/w", branch: "xt/a", blockers: [{ kind: "held-by-process", detail: "pid 42 (vite)", paths: ["/r/w"] }] }, null, 2)
  assert.deepEqual(wt.readRelease(json, "", 1), {
    action: "refused",
    detail: "held-by-process: pid 42",
    worktree: "/r/w",
    blockers: [{ kind: "held-by-process", detail: "pid 42 (vite)", paths: ["/r/w"] }],
  })
  assert.deepEqual(wt.readRelease("", "\u001b[31m✗ --pane is required\u001b[0m\n", 1), { action: "failed", detail: "✗ --pane is required", worktree: null, blockers: [] })
})

test("finishCommand: the non-forced removal from the main checkout, each path one shell word", () => {
  assert.equal(wt.finishCommand("/r", "/r/.xtrm/worktrees/a"), "git -C /r worktree remove /r/.xtrm/worktrees/a")
  assert.equal(wt.finishCommand("/my repo", "/my repo/.xtrm/worktrees/it's"), "git -C '/my repo' worktree remove '/my repo/.xtrm/worktrees/it'\\''s'")
  assert.ok(!wt.finishCommand("/r", "/r/w").includes("--force"))
})

test("closeState maps release's typed action (CORE-2841): released, stopped-not-removed, and every other action a refusal", () => {
  assert.equal(wt.closeState({ action: "released" }), "released")
  assert.equal(wt.closeState({ action: "stopped-not-removed" }), "stopped-kept")
  for (const action of ["refused", "not-a-worktree", "nudged", "confirmed", "checked"]) assert.equal(wt.closeState({ action }), "refused", action)
  assert.equal(wt.closeState({ action: "failed" }), "failed")
})

test("readRelease: a non-zero exit with a printed outcome is that outcome, not a failure", () => {
  const out = JSON.stringify({ action: "stopped-not-removed", detail: "agent stopped, tree kept: re-check after the stop failed (held-by-process: pids 9 have a working directory inside) — retry with xt worktree release --worktree /r/w --confirmed-by <actor>", worktree: "/r/w", branch: "xt/a", blockers: [{ kind: "held-by-process", detail: "pids 9 have a working directory inside", paths: [] }] }, null, 2)
  const outcome = wt.readRelease(out, "", 1)
  assert.equal(outcome.action, "stopped-not-removed")
  assert.equal(outcome.blockers[0]!.kind, "held-by-process")
  assert.equal(wt.readRelease(JSON.stringify({ action: "not-a-worktree", detail: "not a git worktree — nothing to release", blockers: [] }), "", 1).action, "not-a-worktree")
  assert.equal(wt.readRelease("", "  ✗ --pane is required\n", 1).action, "failed")
})

test("retryArgv releases by path with the confirming actor; parseAction takes retry-close with the pane id only", () => {
  assert.deepEqual(wt.retryArgv("/r/.xtrm/worktrees/a", "pi-viewer:op"), ["xt", "worktree", "release", "--worktree", "/r/.xtrm/worktrees/a", "--confirmed-by", "pi-viewer:op"])
  assert.deepEqual(wt.parseAction({ paneId: "%7", action: "retry-close" }), { paneId: "%7", action: "retry-close" })
  assert.equal(wt.parseAction({ paneId: "%7", action: "retry-close", worktree: "/etc" }), "retry-close takes paneId only", "the client never names the path")
})

test("isLinkedWorktree compares git dir and common dir", () => {
  assert.equal(wt.isLinkedWorktree("/r/.git/worktrees/a\n/r/.git\n"), true)
  assert.equal(wt.isLinkedWorktree("/r/.git\n/r/.git\n"), false)
  assert.equal(wt.isLinkedWorktree("/r/.git/\n/r/.git\n"), false, "a trailing slash is the same dir")
  assert.equal(wt.isLinkedWorktree(""), false)
})

test("kill-pane only after a release that removed the tree, and only when the pane still exists", () => {
  const released = { action: "released", detail: "removed /r/w", worktree: "/r/w", blockers: [] }
  assert.equal(wt.shouldKillPane(released, false, true), true)
  assert.equal(wt.shouldKillPane(released, true, true), false, "the tree is still there")
  assert.equal(wt.shouldKillPane(released, false, false), false, "the pane is already gone")
  for (const action of ["refused", "checked", "nudged", "confirmed", "failed"]) assert.equal(wt.shouldKillPane({ ...released, action }, false, true), false, action)
})

test("the dialog's rules: edits off while working; close off while dirty, ahead, hidden or working; the Not pushed line", () => {
  assert.match(editsBlocked("working")!, /off while the agent works/)
  assert.equal(editsBlocked("idle"), null)
  assert.equal(closeBlocked({ files: [], hidden: [], ahead: 0, agentStatus: "idle" }), null)
  assert.equal(closeBlocked({ files: [{ path: "a", glyph: "M", tracked: true }], hidden: [], ahead: 0, agentStatus: "idle" }), "commit and push first")
  assert.equal(closeBlocked({ files: [], hidden: [], ahead: 2, agentStatus: "waiting" }), "commit and push first")
  assert.equal(closeBlocked({ files: [], hidden: [{ path: ".specialists/user/x.json", flag: "skip-worktree" }], ahead: 0, agentStatus: "idle" }), "clear the paths git hides first")
  assert.equal(closeBlocked({ files: [], hidden: [], ahead: 0, agentStatus: "working" }), "the agent is working")
  assert.equal(notPushedText({ ahead: 1, upstream: "origin/xt/a3" }), "1 commit ahead of origin/xt/a3")
  assert.equal(notPushedText({ ahead: 0, upstream: null }), "No upstream; nothing to push")
  assert.equal(notPushedText({ ahead: 3, upstream: null }), "3 commits not on origin · no upstream")
  assert.equal(defaultCommitMessage({ issue: "XTRM-1078", name: "sessiondesign" }), "XTRM-1078: sessiondesign")
  assert.equal(defaultCommitMessage({ issue: null, name: "sessiondesign" }), "sessiondesign")
})

test("the audit form of a commit stores the message as its length and hash", () => {
  const argv = wt.auditGitArgv("/w", [["add", "-A"], ["commit", "-m", "secret text"], ["push", "-u", "origin", "xt/a"]], () => "h")
  assert.equal(argv.join(" ").includes("secret"), false)
  assert.deepEqual(argv, ["git", "--literal-pathspecs", "-C", "/w", "add", "-A", ";", "git", "--literal-pathspecs", "-C", "/w", "commit", "-m", "<message len=11 sha256=h>", ";", "git", "--literal-pathspecs", "-C", "/w", "push", "-u", "origin", "xt/a"])
})

// --- The routes ------------------------------------------------------------------------------------

const SAME_ORIGIN = { origin: "http://127.0.0.1:5199", "sec-fetch-site": "same-origin" }

async function call(url: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const req = Readable.from([Buffer.from(JSON.stringify(init.body ?? {}))]) as unknown as IncomingMessage
  req.method = init.method ?? "POST"
  req.url = url
  req.headers = { host: "127.0.0.1:5199", "content-type": "application/json", ...(init.method === "GET" ? {} : SAME_ORIGIN), ...init.headers }
  let status = 0
  let text = ""
  const res = {
    statusCode: 0,
    setHeader() {},
    end(chunk: Buffer | string) {
      status = (res as unknown as { statusCode: number }).statusCode
      text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk)
      return res
    },
  } as unknown as ServerResponse
  await handleApi(req, res)
  return { status, body: JSON.parse(text) as Record<string, any> }
}

/** A worktree path that does not exist: after a release that removed it, existsSync is false. */
const GONE = join(scratch, "repo", ".xtrm", "worktrees", "a3")
const agentOf = (status: string, worktree: string | null = GONE) => ({ paneId: "%7", name: "a3", status, worktree })
const discoveryWith = (agent: object) => ({ sessions: [{ name: "xx", agents: [agent] }] }) as never

type Call = { kind: string; args: string[]; cwd?: string; env?: Record<string, string> }
const guardReads: string[][] = []
/** `release` answers xt in turn (the last one repeats); `panes` is the list-panes answer. */
/** `removes`: the fake release removes this (empty) directory, as a removing release would. */
type ReleaseAnswer = { stdout: string; exit: number; removes?: string }
/** `panes` is the list-panes answer (`%id\tpid` lines), or a function for one that changes. */
function record(gitAnswers: (args: readonly string[]) => { stdout: string; stderr?: string; exit?: number }, release?: ReleaseAnswer | ReleaseAnswer[], panes: string | (() => string) = "%7\t100\n") {
  const releases = release === undefined ? [] : Array.isArray(release) ? release : [release]
  let released = 0
  guardReads.length = 0
  const calls: Call[] = []
  overrideWorktreeGit(async (worktree, args) => {
    // The main-checkout guard's read (rev-parse) is kept apart: every other call is an action's own.
    if (args[0] === "rev-parse") guardReads.push([worktree, ...args])
    else calls.push({ kind: "git", args: [worktree, ...args] })
    const a = gitAnswers(args)
    return { stdout: a.stdout, stderr: a.stderr ?? "", exit: a.exit ?? 0 }
  })
  overrideMoveTmux(async (args) => {
    calls.push({ kind: "tmux", args })
    if (args[0] === "list-panes") return typeof panes === "function" ? panes() : panes
    if (args[0] === "show-options") return "XTRM-1078\n"
    return ""
  })
  overrideReleaseRunner(async (argv, cwd, env) => {
    calls.push({ kind: "xt", args: argv, cwd, env })
    const answer = releases[Math.min(released++, releases.length - 1)]
    if (answer?.removes && existsSync(answer.removes)) rmdirSync(answer.removes)
    return { stdout: answer?.stdout ?? "", stderr: "", exit: answer?.exit ?? 0 }
  })
  overridePickerRun(async () => `${join(scratch, "repo")}/.git\n`)
  // The kept-tree store's load-time check would run real git on the tests' plain directories.
  overrideLinkedTree((tree) => existsSync(tree))
  return calls
}
/** Undoes every seam and forgets the kept trees, so no test sees another's state. */
function restore() {
  resetKeptTrees()
  overrideLinkedTree(null)
  overrideWorktreeGit(null)
  overrideMoveTmux(null)
  overrideReleaseRunner(null)
  overridePickerRun(null)
  overrideWriteDiscovery(null)
}
/** A linked worktree's rev-parse answer: its git dir under the common dir's worktrees/. */
const LINKED = `${scratch}/repo/.git/worktrees/a3\n${scratch}/repo/.git\n`
const gitClean = (args: readonly string[]) => ({ stdout: args[0] === "status" ? CLEAN : args[0] === "rev-parse" ? LINKED : "" })
const gitDirty = (args: readonly string[]) => ({ stdout: args[0] === "status" ? DIRTY : args[0] === "rev-parse" ? LINKED : "" })
const lastAudit = () => readFileSync(process.env.PI_VIEWER_AUDIT_FILE!, "utf8").trim().split("\n").map((l) => JSON.parse(l)).at(-1)

test("GET /api/worktree-status: git read only, with the files, the Not pushed count, the agent state and the issue", async () => {
  seedDiscovery(discoveryWith(agentOf("idle")))
  const calls = record(gitDirty)
  const answer = await call("/api/worktree-status?paneId=%257", { method: "GET" })
  assert.equal(answer.status, 200, JSON.stringify(answer.body))
  assert.equal(answer.body.branch, "xt/a3")
  assert.equal(answer.body.ahead, 1)
  assert.equal(answer.body.files.length, 5)
  assert.equal(answer.body.agentStatus, "idle")
  assert.equal(answer.body.issue, "XTRM-1078")
  assert.deepEqual(calls.filter((c) => c.kind === "git").map((c) => c.args[1]), ["status", "ls-files"])
  assert.equal(calls.some((c) => c.kind === "xt"), false, "never release --dry-run to read state")
  assert.equal((await call("/api/worktree-status?paneId=7", { method: "GET" })).status, 400)
  assert.equal((await call("/api/worktree-status?paneId=%259", { method: "GET" })).status, 404)
  seedDiscovery(discoveryWith(agentOf("idle", null)))
  assert.equal((await call("/api/worktree-status?paneId=%257", { method: "GET" })).status, 409)
  restore()
})

test("a pane whose worktree is a main checkout is refused for the read and every action: nothing runs", async () => {
  const main = join(scratch, "repo")
  seedDiscovery(discoveryWith(agentOf("idle", main)))
  overrideWriteDiscovery(async () => discoveryWith(agentOf("idle", main)))
  // A main checkout: git dir and common dir are one directory.
  const calls = record((args) => (args[0] === "rev-parse" ? { stdout: `${main}/.git\n${main}/.git\n` } : gitDirty(args)))
  const read = await call("/api/worktree-status?paneId=%257", { method: "GET" })
  assert.equal(read.status, 409)
  assert.match(read.body.error, /works in the main checkout/)
  // The code lets the dialog tell a pane with no worktree to close from a read that failed (XTRM-1301 follow-up).
  assert.equal(read.body.code, "no_worktree")
  for (const body of [{ action: "close" }, { action: "commit-push", message: "m" }, { action: "discard", files: ["new.ts"] }]) {
    const answer = await call("/api/worktree-action", { body: { paneId: "%7", ...body } })
    assert.equal(answer.status, 409, JSON.stringify(body))
  }
  assert.deepEqual(calls, [], "only the git-dir read ran: no status, tmux or xt")
  assert.ok(guardReads.length > 0 && guardReads.every((r) => r[1] === "rev-parse"))
  restore()
})

test("the main-checkout guard holds for a symlinked spelling of the path (real git, #534 review)", async () => {
  // A real repository with a linked worktree, each also reached through a symlink.
  const base = mkdtempSync(join(scratch, "real-"))
  const main = join(base, "main")
  execFileSync("git", ["init", "-q", "-b", "main", main])
  execFileSync("git", ["-C", main, "-c", "user.name=t", "-c", "user.email=t@l", "commit", "-q", "--allow-empty", "-m", "init"])
  execFileSync("git", ["-C", main, "worktree", "add", "-q", "-b", "xt/l", join(main, ".xtrm", "worktrees", "l")])
  symlinkSync(main, join(base, "main-link"))
  symlinkSync(join(main, ".xtrm", "worktrees", "l"), join(base, "linked-link"))
  overrideMoveTmux(async () => "")
  for (const [path, expected] of [
    [join(base, "main-link"), 409],
    [join(base, "main-link") + "/", 409],
    [join(base, "linked-link"), 200],
  ] as const) {
    seedDiscovery(discoveryWith(agentOf("idle", path)))
    const answer = await call("/api/worktree-status?paneId=%257", { method: "GET" })
    assert.equal(answer.status, expected, `${path}: ${JSON.stringify(answer.body)}`)
  }
  restore()
})

test("the action route: a cross-site request is refused before git, tmux or xt", async () => {
  const calls = record(gitDirty)
  const answer = await call("/api/worktree-action", { body: { paneId: "%7", action: "close" }, headers: { origin: "https://evil.example", "sec-fetch-site": "cross-site" } })
  assert.equal(answer.status, 403)
  assert.deepEqual(calls, [])
  restore()
})

test("the action route: a pane that is not a listed agent is a 404; a working agent is a 409 for every action", async () => {
  overrideWriteDiscovery(async () => discoveryWith({ ...agentOf("working"), paneId: "%8" }))
  const calls = record(gitDirty)
  assert.equal((await call("/api/worktree-action", { body: { paneId: "%7", action: "close" } })).status, 404)
  overrideWriteDiscovery(async () => discoveryWith(agentOf("working")))
  for (const body of [{ action: "close" }, { action: "commit-push", message: "m" }, { action: "discard", files: ["new.ts"] }]) {
    const answer = await call("/api/worktree-action", { body: { paneId: "%7", ...body } })
    assert.equal(answer.status, 409, JSON.stringify(body))
    assert.match(answer.body.error, /working/)
  }
  // Only the main-checkout guard's read-only rev-parse runs (kept apart by record()); no status, write, tmux or xt.
  assert.deepEqual(calls, [], "no git write, tmux or xt call")
  assert.ok(guardReads.every((r) => r[1] === "rev-parse"), JSON.stringify(guardReads))
  restore()
})

test("commit and push: a fresh status, then add, commit and push as separate argv calls in the worktree, and an audit line", async () => {
  overrideWriteDiscovery(async () => discoveryWith(agentOf("idle")))
  const calls = record(gitDirty)
  const answer = await call("/api/worktree-action", { body: { paneId: "%7", action: "commit-push", message: "XTRM-1078: a3" } })
  assert.equal(answer.status, 200, JSON.stringify(answer.body))
  assert.equal(answer.body.status, "ok")
  const git = calls.filter((c) => c.kind === "git").map((c) => c.args)
  assert.deepEqual(git.slice(0, 5), [
    [GONE, ...wt.STATUS_ARGV],
    [GONE, ...wt.HIDDEN_ARGV],
    [GONE, "add", "-A"],
    [GONE, "commit", "-m", "XTRM-1078: a3"],
    [GONE, "push", "-u", "origin", "xt/a3"],
  ])
  assert.equal(git[5]![1], "status", "a fresh status follows")
  const line = lastAudit()
  assert.equal(line.route, "/api/worktree-action")
  assert.equal(JSON.stringify(line).includes("XTRM-1078: a3"), false, "the message text is not stored")
  restore()
})

test("commit and push stops at the first failing call and reports git's reason", async () => {
  overrideWriteDiscovery(async () => discoveryWith(agentOf("idle")))
  const calls = record((args) => (args[0] === "commit" ? { stdout: "", stderr: "husky - pre-commit hook exited with code 1", exit: 1 } : gitDirty(args)))
  const answer = await call("/api/worktree-action", { body: { paneId: "%7", action: "commit-push", message: "m" } })
  assert.equal(answer.body.status, "failed")
  assert.match(answer.body.summary, /git commit failed: husky - pre-commit hook exited with code 1/)
  assert.equal(calls.some((c) => c.args[1] === "push"), false, "no push after a failed commit")
  restore()
})

test("discard: only files in the fresh status; the argv names exactly those files", async () => {
  overrideWriteDiscovery(async () => discoveryWith(agentOf("idle")))
  const calls = record(gitDirty)
  const refused = await call("/api/worktree-action", { body: { paneId: "%7", action: "discard", files: ["new.ts", "not-a-change.ts"] } })
  assert.equal(refused.status, 409)
  const reads = calls.filter((c) => c.kind === "git").map((c) => c.args[1])
  assert.deepEqual(reads, ["status", "ls-files"], "only the status reads ran, no write")
  const answer = await call("/api/worktree-action", { body: { paneId: "%7", action: "discard", files: ["new.ts", "scratch.png"] } })
  assert.equal(answer.status, 200, JSON.stringify(answer.body))
  const writes = calls.filter((c) => c.kind === "git" && (c.args[1] === "restore" || c.args[1] === "clean")).map((c) => c.args.slice(1))
  assert.deepEqual(writes, [
    ["restore", "--staged", "--worktree", "--", "new.ts"],
    ["clean", "-f", "--", "scratch.png"],
  ])
  restore()
})

test("release's scaffold exemption decides which hidden paths the dialog names, so Close thread is never refused on a tree release would remove", () => {
  const tree = mkdtempSync(join(scratch, "exempt-"))
  mkdirSync(join(tree, ".specialists"), { recursive: true })
  symlinkSync("../../.specialists/user", join(tree, ".specialists", "user"))
  for (const path of [".beads/issues.jsonl", ".xtrm/session-meta.json", ".claude/settings.local.json", ".pi/agent/state.json", "AGENTS.md", "CLAUDE.md", ".specialists/user/a.specialist.json"]) {
    assert.equal(wt.releaseExemptsHidden(tree, path), true, path)
  }
  // A `.specialists` entry whose link is gone keeps its flag and is exactly what blocks a close.
  assert.equal(wt.releaseExemptsHidden(tree, ".specialists/default/.serena/project.yml"), false)
  assert.equal(wt.releaseExemptsHidden(tree, "src/x.ts"), false)
  assert.equal(wt.releaseExemptsHidden(join(scratch, "absent"), ".specialists/user/a.json"), false)
})

const HIDDEN = "S .specialists/user/x.json\0h local.cfg\0S .xtrm/session-meta.json\0S .beads/issues.jsonl\0"

test("GET /api/worktree-status reports the paths git hides, leaves out release's scaffolding, and Close thread is refused while a flag stands", async () => {
  seedDiscovery(discoveryWith(agentOf("idle")))
  overrideWriteDiscovery(async () => discoveryWith(agentOf("idle")))
  const calls = record((args) => (args[0] === "ls-files" ? { stdout: HIDDEN } : gitClean(args)))
  const read = await call("/api/worktree-status?paneId=%257", { method: "GET" })
  assert.equal(read.status, 200, JSON.stringify(read.body))
  assert.deepEqual(read.body.hidden, [
    { path: ".specialists/user/x.json", flag: "skip-worktree" },
    { path: "local.cfg", flag: "assume-unchanged" },
  ])
  const refused = await call("/api/worktree-action", { body: { paneId: "%7", action: "close" } })
  assert.equal(refused.status, 409)
  assert.equal(refused.body.error, "Close thread · clear the paths git hides first")
  assert.equal(calls.some((c) => c.kind === "xt"), false, "release never runs on a tree git hides paths in")
  restore()
})

test("unhide: the fresh read's own hidden paths, one update-index call per flag, then the status after", async () => {
  overrideWriteDiscovery(async () => discoveryWith(agentOf("idle")))
  let cleared = false
  const calls = record((args) => {
    if (args[0] === "ls-files") return { stdout: cleared ? "" : HIDDEN }
    if (args[0] === "update-index") {
      cleared = true
      return { stdout: "" }
    }
    return gitClean(args)
  })
  const answer = await call("/api/worktree-action", { body: { paneId: "%7", action: "unhide" } })
  assert.equal(answer.status, 200, JSON.stringify(answer.body))
  assert.equal(answer.body.status, "ok")
  assert.match(answer.body.summary, /^cleared 2 hidden paths/)
  assert.deepEqual(answer.body.status_after.hidden, [])
  const writes = calls.filter((c) => c.kind === "git" && c.args[1] === "update-index").map((c) => c.args.slice(1))
  assert.deepEqual(writes, [
    ["update-index", "--no-skip-worktree", "--", ".specialists/user/x.json"],
    ["update-index", "--no-assume-unchanged", "--", "local.cfg"],
  ])
  assert.equal(lastAudit().outcome.reason_code, "unhide")
  restore()
})

test("unhide: a tree with nothing hidden is refused before any git write", async () => {
  overrideWriteDiscovery(async () => discoveryWith(agentOf("idle")))
  const calls = record(gitClean)
  const answer = await call("/api/worktree-action", { body: { paneId: "%7", action: "unhide" } })
  assert.equal(answer.status, 409)
  assert.match(answer.body.error, /no path hidden/)
  assert.equal(calls.some((c) => c.kind === "git" && c.args[1] === "update-index"), false)
  restore()
})

test("close is refused while the tree is dirty or ahead: release never runs", async () => {
  overrideWriteDiscovery(async () => discoveryWith(agentOf("idle")))
  const calls = record(gitDirty)
  const answer = await call("/api/worktree-action", { body: { paneId: "%7", action: "close" } })
  assert.equal(answer.status, 409)
  assert.equal(answer.body.error, "Close thread · commit and push first")
  assert.equal(calls.some((c) => c.kind === "xt"), false)
  restore()
})

test("close runs in order: re-read git, release from the main checkout with the allowlisted env, then kill-pane", async () => {
  overrideWriteDiscovery(async () => discoveryWith(agentOf("idle")))
  const released = JSON.stringify({ action: "released", detail: `removed ${GONE}; branch xt/a3 kept`, worktree: GONE, branch: "xt/a3", blockers: [] }, null, 2)
  const calls = record(gitClean, { stdout: released, exit: 0 })
  const answer = await call("/api/worktree-action", { body: { paneId: "%7", action: "close" } })
  assert.equal(answer.status, 200, JSON.stringify(answer.body))
  assert.equal(answer.body.status, "ok")
  assert.equal(answer.body.killed, true)
  const order = calls.map((c) => (c.kind === "git" ? `git ${c.args[1]}` : `${c.kind} ${c.args[0] === "xt" ? c.args.slice(1, 3).join(" ") : c.args[0]}`))
  const at = (name: string) => order.indexOf(name)
  assert.ok(at("git status") >= 0 && at("git status") < at("xt worktree release"), order.join(", "))
  assert.ok(at("xt worktree release") < at("tmux list-panes") && at("tmux list-panes") < at("tmux kill-pane"), order.join(", "))
  const xt = calls.find((c) => c.kind === "xt")!
  assert.deepEqual(xt.args.slice(0, 6), ["xt", "worktree", "release", "--pane", "%7", "--confirmed-by"])
  assert.match(xt.args[6]!, /^pi-viewer:[A-Za-z0-9_.-]+$/)
  assert.equal(xt.cwd, join(scratch, "repo"), "release runs from the main checkout, never inside the tree it removes")
  assert.equal("TMUX" in xt.env!, false)
  assert.equal(xt.env!.XTRM_SESSION_SOCKET, process.env.PI_VIEWER_TMUX_SOCKET)
  assert.deepEqual(calls.find((c) => c.args[0] === "kill-pane")!.args, ["kill-pane", "-t", "%7"])
  const line = lastAudit()
  assert.equal(line.outcome.reason_code, "released")
  assert.ok(line.argv.includes("kill-pane"))
  restore()
})

/** A kept tree that exists on disk (Retry close checks it), and release's stopped answer for it. */
function keptTree(): string {
  const tree = join(mkdtempSync(join(scratch, "kept-tree-")), "a3")
  mkdirSync(tree)
  return tree
}
const stoppedFor = (tree: string) =>
  JSON.stringify({
    action: "stopped-not-removed",
    detail: `agent stopped, tree kept: re-check after the stop failed (held-by-process: pids 4242 have a working directory inside) — retry with xt worktree release --worktree ${tree} --confirmed-by <actor>`,
    worktree: tree,
    branch: "xt/a3",
    blockers: [{ kind: "held-by-process", detail: "pids 4242 have a working directory inside", paths: [] }],
  }, null, 2)
const releasedFor = (tree: string) => JSON.stringify({ action: "released", detail: `removed ${tree}; branch xt/a3 kept`, worktree: tree, branch: "xt/a3", blockers: [] }, null, 2)
const MAIN = join(scratch, "repo")
/** After the stop the pane holds a fresh agent in the main checkout. */
const respawned = (status = "waiting") => discoveryWith(agentOf(status, MAIN))

/** Close stops with `tree` kept (exit 1); the pane's pid is then 200. */
async function stopClose(tree: string) {
  overrideWriteDiscovery(async () => discoveryWith(agentOf("idle", tree)))
  const answer = await call("/api/worktree-action", { body: { paneId: "%7", action: "close" } })
  assert.equal(answer.body.status, "stopped", JSON.stringify(answer.body))
  return answer
}

test("close: stopped-not-removed (exit 1) answers stopped, keeps the pane, records the tree; Retry close releases it by path", async () => {
  const tree = keptTree()
  const calls = record(gitClean, [{ stdout: stoppedFor(tree), exit: 1 }, { stdout: releasedFor(tree), exit: 0, removes: tree }], "%7\t200\n")
  const answer = await stopClose(tree)
  assert.equal(answer.body.release, "stopped-not-removed", "a non-zero exit with an outcome is a result")
  assert.equal(answer.body.killed, false)
  assert.match(answer.body.summary, /^stopped-not-removed: agent stopped, tree kept/)
  assert.ok(answer.body.summary.endsWith("--confirmed-by <actor>"), "release's reason is shown whole, not cut at the audit length")
  assert.ok(lastAudit().outcome.summary.length <= 240)
  assert.deepEqual(answer.body.blockers.map((b: { kind: string }) => b.kind), ["held-by-process"])
  assert.equal(answer.body.finish, `git -C ${MAIN} worktree remove ${tree}`, "the copyable command stays, from the main checkout")
  assert.equal(calls.some((c) => c.args[0] === "kill-pane"), false, "the pane is never killed when the tree is kept")
  assert.equal(lastAudit().outcome.status, "stopped")

  // Retry close: the pane now names the main checkout, so the server's own record names the tree.
  overrideWriteDiscovery(async () => respawned())
  calls.length = 0
  const retry = await call("/api/worktree-action", { body: { paneId: "%7", action: "retry-close" } })
  assert.equal(retry.status, 200, JSON.stringify(retry.body))
  assert.equal(retry.body.status, "ok")
  assert.equal(retry.body.action, "retry-close")
  assert.equal(retry.body.killed, true, "the pane's idle new agent is closed")
  const xt = calls.find((c) => c.kind === "xt")!
  assert.deepEqual(xt.args.slice(0, 6), ["xt", "worktree", "release", "--worktree", tree, "--confirmed-by"])
  assert.match(xt.args[6]!, /^pi-viewer:[A-Za-z0-9_.-]+$/)
  assert.equal(xt.cwd, MAIN, "the retry runs from the main checkout")
  assert.equal("TMUX" in xt.env!, false)
  assert.deepEqual(calls.find((c) => c.args[0] === "kill-pane")!.args, ["kill-pane", "-t", "%7"])
  assert.ok(guardReads.some((r) => r[0] === tree && r[1] === "rev-parse"), "the tree is checked to be a linked worktree before the release")
  const line = lastAudit()
  assert.equal(line.outcome.reason_code, "released")
  assert.equal(line.argv[3], "--worktree")

  // The record is spent: a second retry has nothing to release, and its 409 carries the hand command.
  calls.length = 0
  const again = await call("/api/worktree-action", { body: { paneId: "%7", action: "retry-close" } })
  assert.equal(again.status, 409)
  assert.match(again.body.error, /git -C <main checkout> worktree remove <tree>/)
  assert.equal(calls.some((c) => c.kind === "xt"), false)
  restore()
})

test("Retry close: refused while the pane's new agent works, with the command; the record stays", async () => {
  const tree = keptTree()
  const calls = record(gitClean, [{ stdout: stoppedFor(tree), exit: 1 }, { stdout: releasedFor(tree), exit: 0, removes: tree }], "%7\t200\n")
  await stopClose(tree)
  overrideWriteDiscovery(async () => respawned("working"))
  const busy = await call("/api/worktree-action", { body: { paneId: "%7", action: "retry-close" } })
  assert.equal(busy.status, 409)
  assert.match(busy.body.error, /new agent is working/)
  assert.equal(busy.body.finish, `git -C ${MAIN} worktree remove ${tree}`)
  assert.equal(calls.filter((c) => c.kind === "xt").length, 1, "only the close ran release")
  overrideWriteDiscovery(async () => respawned())
  assert.equal((await call("/api/worktree-action", { body: { paneId: "%7", action: "retry-close" } })).body.status, "ok", "the record outlived the refusal")
  restore()
})

test("Retry close: a released retry keeps the pane when its new agent started working meanwhile", async () => {
  const tree = keptTree()
  const calls = record(gitClean, [{ stdout: stoppedFor(tree), exit: 1 }, { stdout: releasedFor(tree), exit: 0, removes: tree }], "%7\t200\n")
  await stopClose(tree)
  let reads = 0
  overrideWriteDiscovery(async () => respawned(reads++ === 0 ? "waiting" : "working"))
  const retry = await call("/api/worktree-action", { body: { paneId: "%7", action: "retry-close" } })
  assert.equal(retry.body.status, "ok")
  assert.equal(retry.body.killed, false)
  assert.match(retry.body.summary, /pane kept: its new agent is working/)
  assert.equal(calls.some((c) => c.args[0] === "kill-pane"), false)
  restore()
})

test("Retry close keeps a gone pane's record, releases by path, and never closes a pane it cannot see", async () => {
  const tree = keptTree()
  let panes = "%7\t200\n"
  const calls = record(gitClean, [{ stdout: stoppedFor(tree), exit: 1 }, { stdout: stoppedFor(tree), exit: 1 }, { stdout: releasedFor(tree), exit: 0, removes: tree }], () => panes)
  await stopClose(tree)
  panes = "%1\t5\n"
  // The pane is gone: nothing to ask about a working agent, and nothing to close.
  const stopped = await call("/api/worktree-action", { body: { paneId: "%7", action: "retry-close" } })
  assert.equal(stopped.status, 200, JSON.stringify(stopped.body))
  assert.equal(stopped.body.status, "stopped")
  assert.equal(calls.filter((c) => c.kind === "xt").length, 2, "the retry released by path")
  assert.equal(calls.some((c) => c.args[0] === "kill-pane"), false, "no kill-pane for a pane that is gone")
  // The record stays (pid null), so the obstacle can be cleared and the tree removed later.
  const kept = await call("/api/worktree-status?paneId=%257", { method: "GET" })
  assert.equal(kept.status, 200, JSON.stringify(kept.body))
  assert.equal(kept.body.stopped.paneGone, true)
  assert.equal(kept.body.stopped.closesPane, false)
  const done = await call("/api/worktree-action", { body: { paneId: "%7", action: "retry-close" } })
  assert.equal(done.body.status, "ok")
  assert.match(done.body.summary, /pane left open: it is gone, so there was nothing to close/)
  assert.equal(calls.some((c) => c.args[0] === "kill-pane"), false)
  assert.match((await call("/api/worktree-action", { body: { paneId: "%7", action: "retry-close" } })).body.error, /no kept worktree/)
  restore()
})

test("Retry close drops the record (409 with the command) when the pane runs another process or the tree is gone", async () => {
  for (const [label, panes, change] of [
    ["pid changed", "%7\t300\n", ""],
    ["tree gone", "%7\t200\n", "remove"],
    ["tree no longer a linked worktree", "%7\t200\n", "unlink"],
  ] as const) {
    const tree = keptTree()
    let current = "%7\t200\n"
    let linked = true
    // After "unlink", git answers one directory for the tree: a main checkout or a plain repository.
    const git = (args: readonly string[]) => (args[0] === "rev-parse" && !linked ? { stdout: `${tree}/.git\n${tree}/.git\n` } : gitClean(args))
    const calls = record(git, { stdout: stoppedFor(tree), exit: 1 }, () => current)
    await stopClose(tree)
    current = panes
    if (change === "remove") rmdirSync(tree)
    if (change === "unlink") linked = false
    overrideWriteDiscovery(async () => respawned())
    const retry = await call("/api/worktree-action", { body: { paneId: "%7", action: "retry-close" } })
    assert.equal(retry.status, 409, label)
    assert.match(retry.body.error, /record is dropped/, label)
    assert.equal(retry.body.finish, `git -C ${MAIN} worktree remove ${tree}`, label)
    assert.equal(calls.filter((c) => c.kind === "xt").length, 1, `${label}: no retry release ran`)
    current = "%7\t200\n"
    const again = await call("/api/worktree-action", { body: { paneId: "%7", action: "retry-close" } })
    assert.match(again.body.error, /no kept worktree/, `${label}: the record is gone`)
    restore()
  }
})

test("Retry close: refused without a recorded tree; a retry that stops again keeps the record", async () => {
  let calls = record(gitClean)
  const none = await call("/api/worktree-action", { body: { paneId: "%9", action: "retry-close" } })
  assert.equal(none.status, 409)
  assert.match(none.body.error, /no kept worktree/)
  assert.equal(calls.some((c) => c.kind === "xt"), false)
  restore()

  const tree = keptTree()
  calls = record(gitClean, { stdout: stoppedFor(tree), exit: 1 }, "%7\t200\n")
  await stopClose(tree)
  overrideWriteDiscovery(async () => respawned())
  assert.equal((await call("/api/worktree-action", { body: { paneId: "%7", action: "retry-close" } })).body.status, "stopped")
  assert.equal((await call("/api/worktree-action", { body: { paneId: "%7", action: "retry-close" } })).body.status, "stopped", "still recorded")
  assert.equal(calls.filter((c) => c.kind === "xt").length, 3)
  assert.equal(calls.some((c) => c.args[0] === "kill-pane"), false)
  restore()
})

test("a stopped close is remembered on disk: the status read answers the kept state, and both survive a viewer restart", async () => {
  const tree = keptTree()
  record(gitClean, [{ stdout: stoppedFor(tree), exit: 1 }, { stdout: releasedFor(tree), exit: 0, removes: tree }], "%7\t200\n")
  await stopClose(tree)
  const file = process.env.PI_VIEWER_KEPT_TREES_FILE!
  assert.ok(existsSync(file), "the record is on disk, not only in memory (XTRM-1179)")
  const saved = JSON.parse(readFileSync(file, "utf8"))
  assert.equal(saved.version, 1)
  assert.equal(saved.trees["%7"].worktree, tree)
  assert.equal(saved.trees["%7"].root, MAIN)
  assert.equal(saved.trees["%7"].pid, 200)
  assert.match(saved.trees["%7"].detail, /agent stopped, tree kept/)

  // The pane names the main checkout now, so the ordinary git read would refuse it; the read answers the record.
  seedDiscovery(respawned())
  const read = await call("/api/worktree-status?paneId=%257", { method: "GET" })
  assert.equal(read.status, 200, JSON.stringify(read.body))
  assert.equal(read.body.worktree, tree)
  assert.equal(read.body.stopped.worktree, tree)
  assert.equal(read.body.stopped.root, MAIN)
  assert.equal(read.body.stopped.finish, `git -C ${MAIN} worktree remove ${tree}`)
  assert.equal(read.body.stopped.closesPane, true, "the record knows the pane's process, so Retry close closes it")
  assert.match(read.body.stopped.detail, /^agent stopped, tree kept/)
  assert.deepEqual(read.body.stopped.blockers.map((b: { kind: string }) => b.kind), ["held-by-process"])
  assert.equal(read.body.files, undefined, "the dialog does not read git state for a kept tree")

  // A viewer restart: the in-memory copy is gone, and both the read and Retry close come from the file.
  clearKeptTreeCache()
  const after = await call("/api/worktree-status?paneId=%257", { method: "GET" })
  assert.equal(after.body.stopped.worktree, tree)
  const retry = await call("/api/worktree-action", { body: { paneId: "%7", action: "retry-close" } })
  assert.equal(retry.status, 200, JSON.stringify(retry.body))
  assert.equal(retry.body.status, "ok")
  assert.equal(JSON.parse(readFileSync(file, "utf8")).trees["%7"], undefined, "a released retry spends the record")
  restore()
})

test("Retry close: a record whose stop could not read the pane never closes the pane (#537 review)", async () => {
  const tree = keptTree()
  resetKeptTrees()
  // A stop whose pane list could not be read records pid null; the fresh read below does name a process.
  recordKeptTree("%7", { worktree: tree, root: MAIN, pid: null, detail: "agent stopped, tree kept", blockers: [], at: new Date().toISOString() })
  const calls = record(gitClean, { stdout: releasedFor(tree), exit: 0, removes: tree }, "%7\t200\n")
  overrideWriteDiscovery(async () => respawned())
  const retry = await call("/api/worktree-action", { body: { paneId: "%7", action: "retry-close" } })
  assert.equal(retry.status, 200, JSON.stringify(retry.body))
  assert.equal(retry.body.status, "ok", "the release still runs")
  assert.equal(retry.body.killed, false, "an unknown recorded process id never closes the pane")
  assert.equal(calls.some((c) => c.args[0] === "kill-pane"), false, "kill-pane is never called for that record")
  assert.match(retry.body.summary, /pane left open/, "the answer says the pane stays open")
  assert.doesNotMatch(retry.body.summary, /pane closed/)
  assert.equal(JSON.parse(readFileSync(process.env.PI_VIEWER_KEPT_TREES_FILE!, "utf8")).trees["%7"], undefined)
  restore()
})

test("worktree-status: a kept record whose stop could not read the pane answers closesPane false (#537 review)", async () => {
  const tree = keptTree()
  resetKeptTrees()
  recordKeptTree("%7", { worktree: tree, root: MAIN, pid: null, detail: "agent stopped, tree kept", blockers: [], at: new Date().toISOString() })
  record(gitClean, undefined, "%7\t200\n")
  seedDiscovery(respawned())
  const read = await call("/api/worktree-status?paneId=%257", { method: "GET" })
  assert.equal(read.status, 200, JSON.stringify(read.body))
  assert.equal(read.body.stopped.worktree, tree)
  assert.equal(read.body.stopped.closesPane, false, "the dialog must promise no close it cannot do")
  restore()
})

test("Retry close: a retry that stops again with pid null keeps the record null, so the next retry never closes the pane (#537 review)", async () => {
  const tree = keptTree()
  resetKeptTrees()
  recordKeptTree("%7", { worktree: tree, root: MAIN, pid: null, detail: "agent stopped, tree kept", blockers: [], at: new Date().toISOString() })
  const file = process.env.PI_VIEWER_KEPT_TREES_FILE!
  const calls = record(gitClean, [{ stdout: stoppedFor(tree), exit: 1 }, { stdout: releasedFor(tree), exit: 0, removes: tree }], "%7\t200\n")
  overrideWriteDiscovery(async () => respawned())

  const again = await call("/api/worktree-action", { body: { paneId: "%7", action: "retry-close" } })
  assert.equal(again.status, 200, JSON.stringify(again.body))
  assert.equal(again.body.status, "stopped")
  const kept = JSON.parse(readFileSync(file, "utf8")).trees["%7"]
  assert.equal(kept.pid, null, "the fresh pane pid is never written into a record that had none")

  const released = await call("/api/worktree-action", { body: { paneId: "%7", action: "retry-close" } })
  assert.equal(released.status, 200, JSON.stringify(released.body))
  assert.equal(released.body.status, "ok")
  assert.equal(released.body.killed, false)
  assert.equal(calls.some((c) => c.args[0] === "kill-pane"), false, "the upgraded pid would have been killed here")
  restore()
})

test("Retry close: a pane that runs another process by the time release runs is left open, and the answer says so (#537 review)", async () => {
  const tree = keptTree()
  resetKeptTrees()
  recordKeptTree("%7", { worktree: tree, root: MAIN, pid: 200, detail: "agent stopped, tree kept", blockers: [], at: new Date().toISOString() })
  let reads = 0
  const calls = record(gitClean, { stdout: releasedFor(tree), exit: 0, removes: tree }, () => (reads++ === 0 ? "%7\t200\n" : "%7\t300\n"))
  overrideWriteDiscovery(async () => respawned())

  const retry = await call("/api/worktree-action", { body: { paneId: "%7", action: "retry-close" } })
  assert.equal(retry.status, 200, JSON.stringify(retry.body))
  assert.equal(retry.body.status, "ok")
  assert.equal(retry.body.killed, false, "a pane that changed process is not closed")
  assert.equal(calls.some((c) => c.args[0] === "kill-pane"), false)
  assert.match(retry.body.summary, /pane left open: it runs another process now \(pid 300\)/, "the answer names the pane it left open")
  restore()
})

test("Retry close: the record's root is compared by real path, so a symlinked main checkout is not dropped (#537 review)", async () => {
  const tree = keptTree()
  resetKeptTrees()
  mkdirSync(MAIN, { recursive: true })
  const link = join(scratch, "main-link")
  if (!existsSync(link)) symlinkSync(MAIN, link)
  recordKeptTree("%7", { worktree: tree, root: link, pid: 200, detail: "agent stopped, tree kept", blockers: [], at: new Date().toISOString() })
  record(gitClean, { stdout: releasedFor(tree), exit: 0, removes: tree }, "%7\t200\n")
  overrideWriteDiscovery(async () => respawned())

  const retry = await call("/api/worktree-action", { body: { paneId: "%7", action: "retry-close" } })
  assert.equal(retry.status, 200, JSON.stringify(retry.body))
  assert.equal(retry.body.status, "ok")
  restore()
})

test("the stopped note names the pane's fate in both cases, and the flag says which branch rendered (#537 review)", () => {
  assert.match(stoppedPaneNote(true), /the pane's new agent will be closed too/)
  assert.doesNotMatch(stoppedPaneNote(true), /pane stays open/)
  assert.match(stoppedPaneNote(false), /the pane stays open, because the stop could not read its process id/)
  assert.doesNotMatch(stoppedPaneNote(false), /will be closed too/)
  assert.equal(closesPaneFlag(true), "yes")
  assert.equal(closesPaneFlag(false), "no")
})

test("Retry close: a record whose tree belongs to another main checkout is dropped (#537 review)", async () => {
  const tree = keptTree()
  resetKeptTrees()
  const other = join(scratch, "other-main")
  recordKeptTree("%7", { worktree: tree, root: other, pid: 200, detail: "agent stopped, tree kept", blockers: [], at: new Date().toISOString() })
  const calls = record(gitClean, { stdout: releasedFor(tree), exit: 0 }, "%7\t200\n")
  overrideWriteDiscovery(async () => respawned())
  const retry = await call("/api/worktree-action", { body: { paneId: "%7", action: "retry-close" } })
  assert.equal(retry.status, 409, JSON.stringify(retry.body))
  assert.match(retry.body.error, /belongs to .*repo.*, not the recorded/)
  assert.equal(retry.body.finish, `git -C ${MAIN} worktree remove ${tree}`, "the command runs in the checkout the tree really belongs to")
  assert.equal(calls.some((c) => c.kind === "xt"), false, "nothing is released when the root does not match")
  const again = await call("/api/worktree-action", { body: { paneId: "%7", action: "retry-close" } })
  assert.equal(again.status, 409)
  assert.match(again.body.error, /no kept worktree is recorded/, "the record was dropped")
  restore()
})

test("Retry close: a tmux or git error is unknown, not absence: 503 with the command, and the record stays", async () => {
  const tree = keptTree()
  record(gitClean, { stdout: stoppedFor(tree), exit: 1 }, "%7\t200\n")
  await stopClose(tree)
  const file = process.env.PI_VIEWER_KEPT_TREES_FILE!

  // tmux cannot list the panes: the pane is not known to be gone.
  overrideMoveTmux(async () => {
    throw new Error("tmux: lost server")
  })
  const outage = await call("/api/worktree-action", { body: { paneId: "%7", action: "retry-close" } })
  assert.equal(outage.status, 503)
  assert.match(outage.body.error, /lost server/)
  assert.match(outage.body.error, /record is kept/)
  assert.equal(outage.body.finish, `git -C ${MAIN} worktree remove ${tree}`)
  assert.ok(JSON.parse(readFileSync(file, "utf8")).trees["%7"], "the record survives a tmux error")

  // git cannot run (a spawn failure is exit -1, never git's own refusal): also unknown.
  record((args) => (args[0] === "rev-parse" ? { stdout: "", stderr: "spawn git ENOENT", exit: -1 } : gitClean(args)), undefined, "%7\t200\n")
  const gitOutage = await call("/api/worktree-action", { body: { paneId: "%7", action: "retry-close" } })
  assert.equal(gitOutage.status, 503)
  assert.match(gitOutage.body.error, /could not check .* with git/)
  assert.ok(JSON.parse(readFileSync(file, "utf8")).trees["%7"], "the record survives a git error")

  // With tmux and git back, the same record still releases by path.
  record(gitClean, { stdout: releasedFor(tree), exit: 0, removes: tree }, "%7\t200\n")
  assert.equal((await call("/api/worktree-action", { body: { paneId: "%7", action: "retry-close" } })).body.status, "ok")
  restore()
})

test("the status read answers the kept state for a gone pane, and drops the record once the pane runs another process or the tree is gone", async () => {
  const file = process.env.PI_VIEWER_KEPT_TREES_FILE!
  for (const [label, panes, change] of [
    ["pid changed", "%7\t300\n", ""],
    ["tree gone", "%7\t200\n", "remove"],
  ] as const) {
    const tree = keptTree()
    record(gitClean, { stdout: stoppedFor(tree), exit: 1 }, "%7\t200\n")
    await stopClose(tree)
    if (change === "remove") rmdirSync(tree)
    // The ordinary read of this pane refuses the main checkout; the record is dropped first.
    record((args) => (args[0] === "rev-parse" ? { stdout: `${MAIN}/.git\n${MAIN}/.git\n` } : gitClean(args)), undefined, panes)
    seedDiscovery(respawned())
    const read = await call("/api/worktree-status?paneId=%257", { method: "GET" })
    assert.equal(read.status, 409, label)
    assert.match(read.body.error, /main checkout/, label)
    assert.equal(JSON.parse(readFileSync(file, "utf8")).trees["%7"], undefined, `${label}: the record is dropped`)
    restore()
  }
})

test("the status read answers the stopped state for a record whose pane is gone, without a git read of the main checkout", async () => {
  const tree = keptTree()
  record(gitClean, { stdout: stoppedFor(tree), exit: 1 }, "%7\t200\n")
  await stopClose(tree)
  record(gitClean, undefined, "%1\t5\n")
  const read = await call("/api/worktree-status?paneId=%257", { method: "GET" })
  assert.equal(read.status, 200, JSON.stringify(read.body))
  assert.equal(read.body.worktree, tree)
  assert.equal(read.body.stopped.paneGone, true)
  assert.equal(read.body.stopped.closesPane, false)
  assert.equal(read.body.stopped.finish, `git -C ${MAIN} worktree remove ${tree}`)
  restore()
})

test("close: refused, not-a-worktree and nudged (each exit 1) are answered verbatim as refusals; nothing is killed", async () => {
  for (const action of ["refused", "not-a-worktree", "nudged"]) {
    overrideWriteDiscovery(async () => discoveryWith(agentOf("idle")))
    const out = JSON.stringify({ action, detail: `${action} detail`, worktree: GONE, branch: "xt/a3", blockers: [{ kind: "dirty", detail: "1 changed path", paths: ["x"] }] }, null, 2)
    const calls = record(gitClean, { stdout: out, exit: 1 })
    const answer = await call("/api/worktree-action", { body: { paneId: "%7", action: "close" } })
    assert.equal(answer.status, 200, action)
    assert.equal(answer.body.status, "refused", action)
    assert.equal(answer.body.summary, `${action}: ${action} detail`)
    assert.deepEqual(answer.body.blockers, [{ kind: "dirty", detail: "1 changed path", paths: ["x"] }])
    assert.equal(answer.body.finish, undefined)
    assert.equal(calls.some((c) => c.args[0] === "kill-pane"), false)
    // A refusal records nothing to retry.
    assert.equal((await call("/api/worktree-action", { body: { paneId: "%7", action: "retry-close" } })).status, 409)
    restore()
  }
})

test("close: no kill-pane when release refused (its blockers verbatim), kept the tree, or the pane is already gone", async () => {
  overrideWriteDiscovery(async () => discoveryWith(agentOf("idle")))
  const refusedOut = JSON.stringify({ action: "refused", detail: "held-by-process: pid 42", worktree: GONE, branch: "xt/a3", blockers: [{ kind: "held-by-process", detail: "pid 42 node vite", paths: [GONE] }] }, null, 2)
  let calls = record(gitClean, { stdout: refusedOut, exit: 1 })
  let answer = await call("/api/worktree-action", { body: { paneId: "%7", action: "close" } })
  assert.equal(answer.body.status, "refused")
  assert.deepEqual(answer.body.blockers, [{ kind: "held-by-process", detail: "pid 42 node vite", paths: [GONE] }])
  assert.equal(calls.some((c) => c.args[0] === "kill-pane"), false)
  restore()

  // Released, but the path is still on disk: release did not remove it.
  const kept = mkdtempSync(join(scratch, "kept-"))
  overrideWriteDiscovery(async () => discoveryWith(agentOf("idle", kept)))
  calls = record(gitClean, { stdout: JSON.stringify({ action: "released", detail: "not registered — already released", blockers: [] }), exit: 0 })
  answer = await call("/api/worktree-action", { body: { paneId: "%7", action: "close" } })
  assert.equal(answer.body.killed, false)
  assert.equal(calls.some((c) => c.args[0] === "kill-pane"), false)
  restore()

  overrideWriteDiscovery(async () => discoveryWith(agentOf("idle")))
  calls = record(gitClean, { stdout: JSON.stringify({ action: "released", detail: "removed", blockers: [] }), exit: 0 }, "%1\t5\n%2\t6\n")
  answer = await call("/api/worktree-action", { body: { paneId: "%7", action: "close" } })
  assert.equal(answer.body.status, "ok")
  assert.equal(answer.body.killed, false)
  assert.equal(calls.some((c) => c.args[0] === "kill-pane"), false)
  restore()
})
