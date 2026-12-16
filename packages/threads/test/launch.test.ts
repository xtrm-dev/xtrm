/**
 * POST /api/launch and the picker reads (XTRM-1163, design note XTRM-1078 §3.4, §6, §7). The planner is
 * pure; the route runs with a recording launch runner, so no xt and no tmux are ever started here.
 */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import test from "node:test"

const auditDir = mkdtempSync(join(tmpdir(), "threads-audit-"))
process.env.PI_VIEWER_AUDIT_FILE = join(auditDir, "actions.jsonl")

const { handleApi, overrideLaunchRunner } = await import("../server/api.ts")
const { auditArgv, CODEX_PLACEMENT_REASON, launchEnv, launchPlan, readOutcome, SUMMARY_MAX } = await import("../server/launch.ts")
const { refusalText, REFUSAL_TEXT } = await import("../src/shared/launch.ts")
const { mapIssue, mapProjects, mapRoles, overridePickerRun, parseWindows } = await import("../server/pickers.ts")

const deps = {
  isDir: (p: string) => p === "/repo" || p === "/plain",
  repoRoot: (p: string) => (p === "/repo" ? "/repo" : null),
  socket: "/tmp/pv/s.sock",
  env: { HOME: "/h", PATH: "/bin", USER: "u", LANG: "C.UTF-8", TMUX: "/tmp/tmux-1000/default,1,0", TMUX_PANE: "%3", XTMUX_AGENT_ISSUE: "XTRM-1", XTMUX_AGENT_ROLE: "lead", SUBSTRATE_HOLDER: "x" },
  windows: [{ session: "xx", index: 1 }, { session: "xx", index: 2 }, { session: "probe", index: 0 }],
}
const base = { runtime: "claude", cwd: "/repo", placement: { kind: "session" } }
const plan = (body: unknown) => launchPlan(body, deps)

test("a minimal New session launch builds xt <runtime> --no-attach --json --new-session", () => {
  const p = plan(base)
  assert.ok(p.ok)
  assert.deepEqual(p.argv, ["xt", "claude", "--no-attach", "--json", "--new-session"])
})

test("every option lands as its own flag, the name first and the prompt last", () => {
  const p = plan({ ...base, runtime: "pi", name: "fix-1", role: "worker", model: "openai/gpt-5", base: "origin/stable", prompt: "  -start with a dash  " })
  assert.ok(p.ok)
  assert.deepEqual(p.argv, ["xt", "pi", "fix-1", "--no-attach", "--json", "--new-session", "--role", "worker", "--model", "openai/gpt-5", "--base", "origin/stable", "--prompt", "-start with a dash"])
})

test("codex gets no --new-session (it has no such flag)", () => {
  const p = plan({ ...base, runtime: "codex" })
  assert.ok(p.ok)
  assert.deepEqual(p.argv, ["xt", "codex", "--no-attach", "--json"])
})

test("the child env is the allowlist plus XTRM_SESSION_SOCKET: no TMUX, no inherited identity", () => {
  const p = plan(base)
  assert.ok(p.ok)
  assert.deepEqual(p.env, { HOME: "/h", PATH: "/bin", USER: "u", LANG: "C.UTF-8", XTRM_SESSION_SOCKET: "/tmp/pv/s.sock" })
  assert.deepEqual(launchEnv({}, "/s"), { XTRM_SESSION_SOCKET: "/s" })
  assert.equal(launchEnv({ PATH: "/r/node_modules/.bin:/r/pkg/node_modules/.bin/:/usr/bin:/home/u/.local/bin" }, "/s").PATH, "/usr/bin:/home/u/.local/bin", "npm's node_modules/.bin entries are dropped")
})

test("validation refuses what the console endpoint refuses", () => {
  const cases: [unknown, number, RegExp][] = [
    [null, 400, /invalid body/],
    [{ ...base, runtime: "bash" }, 400, /runtime/],
    [{ ...base, cwd: "repo" }, 400, /absolute/],
    [{ ...base, cwd: "/nope" }, 400, /not a directory/],
    [{ ...base, cwd: "/plain" }, 400, /not inside a git repository/],
    [{ ...base, cwd: "/repo\n" }, 400, /absolute/],
    [{ ...base, extra: 1 }, 400, /unknown launch field extra/],
    [{ ...base, role: "--yolo" }, 400, /must not start with "-"/],
    [{ ...base, model: "a\u0007b" }, 400, /control/],
    [{ ...base, name: "has space" }, 400, /name must be/],
    [{ ...base, issue: "not a key" }, 400, /issue key/],
    [{ ...base, runtime: "pi", model: "anthropic/claude-opus-5-5" }, 400, /Anthropic/],
    [{ ...base, role: "worker", issue: "XTRM-1", prompt: "also this" }, 400, /issue is the prompt/],
    [{ ...base, placement: { kind: "nowhere" } }, 400, /placement/],
    [{ ...base, placement: { kind: "session", session: "x" } }, 400, /placement/],
    [{ ...base, placement: { kind: "window" } }, 400, /placement.session/],
    [{ ...base, placement: { kind: "window", session: "-t" } }, 400, /placement.session/],
    [{ ...base, placement: { kind: "window", session: "xx:1" } }, 400, /placement.session/],
    [{ ...base, placement: { kind: "window", session: "xx", windowName: "-x" } }, 400, /windowName/],
    [{ ...base, placement: { kind: "window", session: "xx", windowName: "a\nb" } }, 400, /windowName/],
    [{ ...base, placement: { kind: "window", session: "xx", window: 1 } }, 400, /session and windowName only/],
    [{ ...base, placement: { kind: "pane", session: "xx" } }, 400, /window index/],
    [{ ...base, placement: { kind: "pane", session: "xx", window: "1" } }, 400, /window index/],
    [{ ...base, placement: { kind: "pane", session: "xx", window: -1 } }, 400, /window index/],
    [{ ...base, placement: { kind: "pane", session: "xx", window: 1, layout: "--x" } }, 400, /layout/],
    [{ ...base, placement: { kind: "pane", session: "xx", window: 1, windowName: "w" } }, 400, /session, window and layout only/],
  ]
  for (const [body, code, reason] of cases) {
    const p = plan(body)
    assert.ok(!p.ok, JSON.stringify(body))
    assert.equal(p.code, code, JSON.stringify(body))
    assert.match(p.reason, reason, JSON.stringify(body))
  }
})

test("a leading tmux target sigil (= + % @ $) or dash on a session or window name is refused (#530 review)", () => {
  for (const sigil of ["=", "+", "%", "@", "$", "-"]) {
    for (const placement of [
      { kind: "window", session: `${sigil}xx` },
      { kind: "pane", session: `${sigil}xx`, window: 1 },
      { kind: "window", session: "xx", windowName: `${sigil}w` },
    ]) {
      const p = plan({ ...base, placement })
      assert.ok(!p.ok, JSON.stringify(placement))
      assert.equal(p.code, 400, JSON.stringify(placement))
      assert.match(p.reason, placement.windowName ? /windowName/ : /placement.session/)
    }
  }
  // The sigils are allowed after the first character, as tmux allows them in a name.
  const inner = plan({ ...base, placement: { kind: "window", session: "xx", windowName: "w=1+2" } })
  assert.ok(inner.ok, JSON.stringify(inner))
})

test("a: a pane placement names its session:window and the layout (CORE-2826)", () => {
  for (const runtime of ["claude", "pi"]) {
    const p = plan({ ...base, runtime, placement: { kind: "pane", session: "xx", window: 2 } })
    assert.ok(p.ok, JSON.stringify(p))
    assert.deepEqual(p.argv, ["xt", runtime, "--no-attach", "--json", "--pane", "xx:2", "--layout", "tiled"])
    assert.deepEqual(p.request.placement, { kind: "pane", session: "xx", window: 2 })
  }
  const even = plan({ ...base, name: "t1", placement: { kind: "pane", session: "xx", window: 1, layout: "even-horizontal" } })
  assert.ok(even.ok)
  assert.deepEqual(even.argv, ["xt", "claude", "t1", "--no-attach", "--json", "--pane", "xx:1", "--layout", "even-horizontal"])
})

test("b: a window placement names its session, and the window name when one is given", () => {
  const p = plan({ ...base, runtime: "pi", role: "worker", placement: { kind: "window", session: "probe", windowName: "w 2" } })
  assert.ok(p.ok, JSON.stringify(p))
  assert.deepEqual(p.argv, ["xt", "pi", "--no-attach", "--json", "--window", "--session", "probe", "--window-name", "w 2", "--role", "worker"])
  const bare = plan({ ...base, placement: { kind: "window", session: "probe", windowName: "" } })
  assert.ok(bare.ok)
  assert.deepEqual(bare.argv, ["xt", "claude", "--no-attach", "--json", "--window", "--session", "probe"])
})

test("a window or pane target that tmux no longer lists is refused (409), never launched elsewhere", () => {
  const cases: [unknown, RegExp][] = [
    [{ kind: "window", session: "gone" }, /session gone is gone/],
    [{ kind: "pane", session: "gone", window: 1 }, /session gone is gone/],
    [{ kind: "pane", session: "xx", window: 7 }, /window xx:7 is gone/],
  ]
  for (const [placement, reason] of cases) {
    const p = plan({ ...base, placement })
    assert.ok(!p.ok, JSON.stringify(placement))
    assert.equal(p.code, 409)
    assert.match(p.reason, reason)
  }
  const unread = launchPlan({ ...base, placement: { kind: "window", session: "xx" } }, { ...deps, windows: null })
  assert.ok(!unread.ok)
  assert.equal(unread.code, 409)
  assert.match(unread.reason, /could not be read/)
  // A new session needs no target: no tmux read at all.
  assert.ok(launchPlan(base, { ...deps, windows: undefined }).ok)
})

test("codex takes a new session only: a window or pane is refused with its reason (CORE-2829)", () => {
  for (const placement of [{ kind: "window", session: "xx" }, { kind: "pane", session: "xx", window: 1 }]) {
    const p = plan({ ...base, runtime: "codex", placement })
    assert.ok(!p.ok)
    assert.equal(p.code, 409)
    assert.equal(p.reason, CODEX_PLACEMENT_REASON)
  }
})

test("xt's placement refusal is read as a failure with its code, and the code has plain words", () => {
  const refused = JSON.stringify({ schema_version: "xtrm.command-outcome.v1", status: "rejected", reason_code: "pane_target_requires_session", summary: "--pane requires a tmux session: pass <session>:<window>, or set \"session\" in the launch config", side_effects: [] })
  const o = readOutcome(refused, "", 1)
  assert.equal(o.status, "failed")
  assert.equal(o.reason_code, "pane_target_requires_session")
  assert.equal(o.exit, null)
  for (const code of ["pane_target_requires_session", "window_requires_session", "workers_requires_session"]) {
    assert.ok(REFUSAL_TEXT[code], code)
    assert.equal(refusalText(code), REFUSAL_TEXT[code])
    assert.ok(!refusalText(code)!.includes("_"), "plain words, not the code")
  }
  assert.equal(refusalText("session_created_readiness_unverified"), null)
  assert.equal(refusalText(null), null)
})

const OUTCOME = JSON.stringify({ schema_version: "xtrm.command-outcome.v1", status: "ok", reason_code: "session_created_readiness_unverified", summary: "Detached pi session created", identity: { session_name: "pi-x", pane_id: "%1" }, worktree: { path: "/r/.xtrm/worktrees/r-x", branch: "xt/x" } })

test("an outcome object is the result", () => {
  const o = readOutcome(`noise\n${OUTCOME}\n`, "", 0)
  assert.deepEqual(o, { status: "ok", reason_code: "session_created_readiness_unverified", summary: "Detached pi session created", session: "pi-x", paneId: "%1", worktree: "/r/.xtrm/worktrees/r-x", branch: "xt/x", exit: null })
})

test("no outcome object: failed, the exit status and xt's last ✗ line (CORE-2828 fallback)", () => {
  const o = readOutcome("", "\u001b[31m✗ Worktree branch already exists: xt/8137\u001b[0m\n", 1)
  assert.equal(o.status, "failed")
  assert.equal(o.reason_code, null)
  assert.equal(o.exit, 1)
  assert.equal(o.summary, "✗ Worktree branch already exists: xt/8137")
})

test("a ✗ line ending in a colon keeps the detail lines that follow it", () => {
  assert.equal(readOutcome("", "✗ Incompatible runtime combination:\n  pi under claude\n  use --x\n", 1).summary, "✗ Incompatible runtime combination: pi under claude use --x")
})

test("the summary is capped, so neither the audit line nor the response carries xt's whole output", () => {
  const long = "x".repeat(5000)
  assert.equal(readOutcome("", `✗ ${long}`, 1).summary.length, SUMMARY_MAX)
  const object = JSON.stringify({ schema_version: "xtrm.command-outcome.v1", status: "failed", summary: long })
  assert.equal(readOutcome(object, "", 1).summary.length, SUMMARY_MAX)
})

test("a non-zero exit fails even when the object says ok", () => {
  assert.equal(readOutcome(OUTCOME, "", 2).status, "failed")
})

test("the audit argv stores the prompt as its length and hash, never its text", () => {
  const argv = auditArgv(["xt", "pi", "--prompt", "secret plan"])
  assert.equal(argv[3]!.includes("secret"), false)
  assert.match(argv[3]!, /^<prompt len=11 sha256=[0-9a-f]{16}>$/)
})

const SAME_ORIGIN = { origin: "http://127.0.0.1:5199", "sec-fetch-site": "same-origin", "content-type": "application/json" }

async function call(url: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const req = Readable.from([Buffer.from(JSON.stringify(init.body ?? {}))]) as unknown as IncomingMessage
  req.method = init.method ?? "POST"
  req.url = url
  req.headers = { host: "127.0.0.1:5199", "content-type": "application/json", ...init.headers }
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

test("the route: a cross-site launch is refused before xt", async () => {
  const runs: string[][] = []
  overrideLaunchRunner(async (argv) => (runs.push(argv), { stdout: OUTCOME, stderr: "", exit: 0 }))
  const answer = await call("/api/launch", { body: { ...base, cwd: process.cwd() }, headers: { origin: "https://evil.example", "sec-fetch-site": "cross-site" } })
  assert.equal(answer.status, 403)
  assert.deepEqual(runs, [])
})

test("the route: a launch runs xt in the cwd with the allowlisted env and writes one audit line", async () => {
  const runs: { argv: string[]; cwd: string; env: Record<string, string> }[] = []
  overrideLaunchRunner(async (argv, cwd, env) => (runs.push({ argv, cwd, env }), { stdout: OUTCOME, stderr: "", exit: 0 }))
  const answer = await call("/api/launch", { body: { ...base, cwd: process.cwd(), prompt: "hello" }, headers: SAME_ORIGIN })
  assert.equal(answer.status, 200, JSON.stringify(answer.body))
  assert.equal(answer.body.status, "ok")
  assert.equal(answer.body.paneId, "%1")
  assert.equal(runs.length, 1)
  // xt runs in the main checkout of the cwd: process.cwd() is packages/threads, so its repository root.
  const main = execFileSync("git", ["-C", process.cwd(), "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8" }).trim().replace(/\/\.git$/, "")
  assert.equal(runs[0]!.cwd, main)
  assert.equal("TMUX" in runs[0]!.env, false)
  assert.ok(runs[0]!.env.XTRM_SESSION_SOCKET)
  const lines = readFileSync(process.env.PI_VIEWER_AUDIT_FILE!, "utf8").trim().split("\n").map((l) => JSON.parse(l))
  const last = lines.at(-1)
  assert.equal(last.route, "/api/launch")
  assert.equal(last.paneId, "%1")
  assert.equal(last.outcome.status, "ok")
  assert.equal(last.cwd, runs[0]!.cwd, "the audit line records the cwd xt ran in")
  assert.equal(last.requestedCwd, process.cwd())
  assert.equal(JSON.stringify(last).includes("hello"), false, "the prompt text never reaches the audit file")
  overrideLaunchRunner(null)
})

test("the route: a cwd inside a linked worktree runs xt in the main checkout (XTRM-1173)", async () => {
  // A linked worktree's common dir is the main checkout's .git; xt refuses to nest a worktree under a linked one.
  const linked = mkdtempSync(join(tmpdir(), "threads-linked-"))
  overridePickerRun(async (file, args) => {
    assert.equal(file, "git")
    assert.deepEqual(args, ["-C", linked, "rev-parse", "--path-format=absolute", "--git-common-dir"])
    return "/home/u/dev/xtrm/.git\n"
  })
  const runs: { argv: string[]; cwd: string }[] = []
  overrideLaunchRunner(async (argv, cwd) => (runs.push({ argv, cwd }), { stdout: OUTCOME, stderr: "", exit: 0 }))
  const answer = await call("/api/launch", { body: { ...base, cwd: linked }, headers: SAME_ORIGIN })
  assert.equal(answer.status, 200, JSON.stringify(answer.body))
  assert.equal(runs.length, 1)
  assert.equal(runs[0]!.cwd, "/home/u/dev/xtrm", "runLaunch gets the main checkout, not the linked worktree")
  const last = readFileSync(process.env.PI_VIEWER_AUDIT_FILE!, "utf8").trim().split("\n").map((l) => JSON.parse(l)).at(-1)
  assert.equal(last.cwd, "/home/u/dev/xtrm")
  assert.equal(last.requestedCwd, linked)
  overrideLaunchRunner(null)
  overridePickerRun(null)
})

test("launchPlan: the run cwd is the repository's main checkout; the request keeps the asked cwd", () => {
  const p = launchPlan({ ...base, cwd: "/repo/.xtrm/worktrees/a" }, { ...deps, isDir: () => true, repoRoot: () => "/repo" })
  assert.ok(p.ok)
  assert.equal(p.runCwd, "/repo")
  assert.equal(p.request.cwd, "/repo/.xtrm/worktrees/a")
})

test("the route: a directory outside any git repository is refused before xt", async () => {
  const runs: string[][] = []
  overrideLaunchRunner(async (argv) => (runs.push(argv), { stdout: OUTCOME, stderr: "", exit: 0 }))
  const answer = await call("/api/launch", { body: { ...base, cwd: tmpdir() }, headers: SAME_ORIGIN })
  assert.equal(answer.status, 400)
  assert.match(answer.body.error, /not inside a git repository/)
  assert.deepEqual(runs, [])
  overrideLaunchRunner(null)
})

test("GET /api/repo resolves a worktree to its main checkout", async () => {
  overridePickerRun(async (file, args) => {
    assert.equal(file, "git")
    assert.deepEqual(args.slice(-3), ["rev-parse", "--path-format=absolute", "--git-common-dir"])
    return "/home/u/dev/xtrm/.git\n"
  })
  const answer = await call(`/api/repo?path=${encodeURIComponent(tmpdir())}`, { method: "GET" })
  assert.equal(answer.status, 200, JSON.stringify(answer.body))
  assert.equal(answer.body.root, "/home/u/dev/xtrm")
  assert.equal((await call("/api/repo?path=relative", { method: "GET" })).status, 400)
  overridePickerRun(null)
})

test("the route: a malformed placement is refused before any tmux read (#530 review)", async () => {
  const reads: string[][] = []
  overridePickerRun(async (file, args) => {
    if (file === "git") return `${process.cwd()}/.git\n`
    reads.push(args)
    return "xx\t1\tthreads\t@3\t2\n"
  })
  for (const placement of [{ kind: "pane", session: "xx" }, { kind: "window", session: "@1" }, { kind: "pane", session: "xx", window: 1, extra: 1 }]) {
    const answer = await call("/api/launch", { body: { ...base, cwd: process.cwd(), placement }, headers: SAME_ORIGIN })
    assert.equal(answer.status, 400, JSON.stringify(placement))
  }
  assert.deepEqual(reads, [], "no list-windows for a body the planner refuses on its shape")
  overridePickerRun(null)
})

test("the route: a pane target is checked against a fresh tmux read; a gone window is a 409 and starts nothing", async () => {
  const runs: string[][] = []
  const reads: string[][] = []
  // A failed outcome skips the fire-and-forget discovery refresh after a successful launch, so the
  // tmux reads counted here are only the launch route's own fresh validation reads.
  const failedOutcome = JSON.stringify({ schema_version: "xtrm.command-outcome.v1", status: "failed", summary: "forced failed for the read count" })
  overrideLaunchRunner(async (argv) => (runs.push(argv), { stdout: failedOutcome, stderr: "", exit: 1 }))
  overridePickerRun(async (file, args) => {
    if (file === "git") return `${process.cwd()}/.git\n`
    // Background discovery from earlier tests may ask the picker for projects/links; only the
    // launch route's own tmux reads belong to this count.
    if (file === "tmux") reads.push(args)
    return "xx\t1\tthreads\t@3\t2\n"
  })
  const gone = await call("/api/launch", { body: { ...base, cwd: process.cwd(), placement: { kind: "pane", session: "xx", window: 4 } }, headers: SAME_ORIGIN })
  assert.equal(gone.status, 409)
  assert.match(gone.body.error, /window xx:4 is gone/)
  assert.deepEqual(runs, [])
  const live = await call("/api/launch", { body: { ...base, cwd: process.cwd(), placement: { kind: "pane", session: "xx", window: 1 } }, headers: SAME_ORIGIN })
  assert.equal(live.status, 200, JSON.stringify(live.body))
  assert.deepEqual((runs[0] as string[]).slice(4), ["--pane", "xx:1", "--layout", "tiled"])
  assert.equal(reads.length, 2, "one fresh list-windows per window or pane launch")
  assert.ok(reads.every((args) => args.includes("list-windows") && args.includes("-S")), JSON.stringify(reads))
  overridePickerRun(null)
  overrideLaunchRunner(null)
})

test("picker mapping: projects with their git roots, issue rows, windows, roles", () => {
  assert.deepEqual(mapProjects([{ id: "prj_a", prefix: "A", name: "a" }], { links: [{ gitRoot: "/r/a", projectId: "prj_a" }, { gitRoot: "/r/b", projectId: "prj_b" }] }), [{ id: "prj_a", prefix: "A", name: "a", gitRoots: ["/r/a"] }])
  assert.deepEqual(mapIssue({ humanRef: "A-1", title: "t", lifecycleState: "open", readinessState: "ready", dispatchable: true, claimState: "none", blockedBy: [], parentRef: "A-0" }), { ref: "A-1", title: "t", lifecycle: "open", readiness: "ready", dispatchable: true, claim: "none", blockedBy: [], parentRef: "A-0" })
  assert.deepEqual(parseWindows("xx\t1\tthreads\t@3\t4\nbad\n"), [{ session: "xx", index: 1, name: "threads", id: "@3", panes: 4 }])
  assert.deepEqual(mapRoles([{ name: "worker", description: "d", category: "build", model: "m" }, { nope: 1 }]), [{ name: "worker", description: "d", category: "build", model: "m" }])
})

test("the issues route walks every page until hasMore is false", async () => {
  const calls: string[][] = []
  overridePickerRun(async (_file, args) => {
    calls.push(args)
    const second = args.includes("--cursor")
    return JSON.stringify({ schema: "substrate-cli/v1", ok: true, data: { rows: [{ humanRef: second ? "A-2" : "A-1", title: "t" }], hasMore: !second, nextCursor: second ? null : "c1" } })
  })
  const answer = await call("/api/issues?project=prj_a", { method: "GET" })
  assert.equal(answer.status, 200)
  assert.deepEqual(answer.body.issues.map((i: { ref: string }) => i.ref), ["A-1", "A-2"])
  assert.deepEqual(calls[1]!.slice(-2), ["--cursor", "c1"])
  assert.equal((await call("/api/issues?project=../etc", { method: "GET" })).status, 400)
  overridePickerRun(null)
})

test("a failing source is a 502 with the CLI's message", async () => {
  overridePickerRun(async () => JSON.stringify({ schema: "substrate-cli/v1", ok: false, command: "project.list", error: "not inside a Git checkout" }))
  const answer = await call("/api/projects", { method: "GET" })
  assert.equal(answer.status, 502)
  assert.match(answer.body.error, /Git checkout/)
  overridePickerRun(null)
})
