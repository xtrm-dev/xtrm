/**
 * POST /api/launch and the picker reads (XTRM-1163, design note XTRM-1078 §3.4, §6, §7). The planner is
 * pure; the route runs with a recording launch runner, so no xt and no tmux are ever started here.
 */
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import test from "node:test"

const auditDir = mkdtempSync(join(tmpdir(), "pi-viewer-audit-"))
process.env.PI_VIEWER_AUDIT_FILE = join(auditDir, "actions.jsonl")

const { handleApi, overrideLaunchRunner } = await import("../server/api.ts")
const { auditArgv, launchEnv, launchPlan, PLACEMENT_REASON, readOutcome, SUMMARY_MAX } = await import("../server/launch.ts")
const { mapIssue, mapProjects, mapRoles, overridePickerRun, parseWindows } = await import("../server/pickers.ts")

const deps = { isDir: (p: string) => p === "/repo" || p === "/plain", repoRoot: (p: string) => (p === "/repo" ? "/repo" : null), socket: "/tmp/pv/s.sock", env: { HOME: "/h", PATH: "/bin", USER: "u", LANG: "C.UTF-8", TMUX: "/tmp/tmux-1000/default,1,0", TMUX_PANE: "%3", XTMUX_AGENT_ISSUE: "XTRM-1", XTMUX_AGENT_ROLE: "lead", SUBSTRATE_HOLDER: "x" } }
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
  ]
  for (const [body, code, reason] of cases) {
    const p = plan(body)
    assert.ok(!p.ok, JSON.stringify(body))
    assert.equal(p.code, code, JSON.stringify(body))
    assert.match(p.reason, reason, JSON.stringify(body))
  }
})

test("window and pane placements are refused with the CORE-2826 reason, never launched elsewhere", () => {
  for (const kind of ["window", "pane"]) {
    const p = plan({ ...base, placement: { kind, session: "xx" } })
    assert.ok(!p.ok)
    assert.equal(p.code, 409)
    assert.equal(p.reason, PLACEMENT_REASON)
  }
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
  assert.equal(runs[0]!.cwd, process.cwd())
  assert.equal("TMUX" in runs[0]!.env, false)
  assert.ok(runs[0]!.env.XTRM_SESSION_SOCKET)
  const lines = readFileSync(process.env.PI_VIEWER_AUDIT_FILE!, "utf8").trim().split("\n").map((l) => JSON.parse(l))
  const last = lines.at(-1)
  assert.equal(last.route, "/api/launch")
  assert.equal(last.paneId, "%1")
  assert.equal(last.outcome.status, "ok")
  assert.equal(JSON.stringify(last).includes("hello"), false, "the prompt text never reaches the audit file")
  overrideLaunchRunner(null)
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

test("the route: a refused placement is a 409 and starts nothing", async () => {
  const runs: string[][] = []
  overrideLaunchRunner(async (argv) => (runs.push(argv), { stdout: OUTCOME, stderr: "", exit: 0 }))
  const answer = await call("/api/launch", { body: { ...base, cwd: process.cwd(), placement: { kind: "pane", session: "xx" } }, headers: SAME_ORIGIN })
  assert.equal(answer.status, 409)
  assert.deepEqual(runs, [])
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
