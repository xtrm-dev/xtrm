/**
 * POST /api/move (XTRM-1166, design note XTRM-1078 §5.5, §6). The planner and the step runner are pure or
 * take an injected tmux; the route runs with a recording tmux, so no tmux is ever started here.
 */
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import test from "node:test"

const auditDir = mkdtempSync(join(tmpdir(), "pi-viewer-move-"))
process.env.PI_VIEWER_AUDIT_FILE = join(auditDir, "actions.jsonl")

const { handleApi, overrideMoveTmux, overrideWriteDiscovery } = await import("../server/api.ts")
const { auditMoveArgv, landed, movePlan, parseMove, parsePanes, runMove } = await import("../server/move.ts")

// xx: @1 holds %1 and %2 (two agents); @2 holds %3 alone. yy: @5 holds %5 alone (its only window).
const PANES = [
  "%1\txx\t$0\t@1\t1\tthreads\t2",
  "%2\txx\t$0\t@1\t1\tthreads\t2",
  "%3\txx\t$0\t@2\t2\tworkers\t1",
  "%5\tyy\t$1\t@5\t1\t\t1",
].join("\n")
const panes = parsePanes(PANES)
const agents = new Set(["%1", "%2", "%3", "%5"])
const plan = (body: unknown) => movePlan(body, { panes, agents })

test("parsePanes reads list-panes -a and drops malformed lines", () => {
  assert.equal(panes.length, 4)
  assert.deepEqual(panes[3], { paneId: "%5", session: "yy", sessionId: "$1", windowId: "@5", windowIndex: 1, windowName: "", windowPanes: 1 })
  assert.deepEqual(parsePanes("junk\n%x\txx\n"), [])
})

test("validation: exactly one subject, known keys, ids and names only", () => {
  const cases: [unknown, RegExp][] = [
    [null, /invalid body/],
    [{ to: { kind: "new-session" } }, /exactly one/],
    [{ paneId: "%1", windowId: "@1", to: { kind: "new-session" } }, /exactly one/],
    [{ paneId: "1", to: { kind: "new-session" } }, /invalid pane id/],
    [{ windowId: "xx:1", to: { kind: "new-session" } }, /invalid window id/],
    [{ paneId: "%1", to: { kind: "new-session" }, extra: 1 }, /paneId or windowId, and to/],
    [{ paneId: "%1", to: "x" }, /to must be an object/],
    [{ paneId: "%1", to: { kind: "window", windowId: "xx:2" } }, /tmux window id/],
    [{ paneId: "%1", to: { kind: "new-window", session: "-t" } }, /session name/],
    [{ paneId: "%1", to: { kind: "new-window", session: "x:y" } }, /session name/],
    [{ paneId: "%1", to: { kind: "new-window", session: "xx", name: "-n" } }, /name/],
    [{ paneId: "%1", to: { kind: "session", session: "yy" } }, /a pane moves to/],
    [{ windowId: "@1", to: { kind: "window", windowId: "@2" } }, /a window moves to/],
    [{ windowId: "@1", to: { kind: "new-session", name: "a.b" } }, /session name/],
  ]
  for (const [body, reason] of cases) {
    const p = plan(body)
    assert.ok(!p.ok, JSON.stringify(body))
    assert.equal(p.code, 400, JSON.stringify(body))
    assert.match(p.reason, reason, JSON.stringify(body))
    assert.equal(typeof parseMove(body), "string")
  }
})

test("a pane joins another window (join-pane, then tiled); the undo joins it back to its window", () => {
  const p = plan({ paneId: "%1", to: { kind: "window", windowId: "@2" } })
  assert.ok(p.ok, JSON.stringify(p))
  assert.deepEqual(p.steps.map((s) => s.args), [["join-pane", "-d", "-s", "%1", "-t", "@2"], ["select-layout", "-t", "@2", "tiled"]])
  assert.deepEqual(p.undo, { paneId: "%1", to: { kind: "window", windowId: "@1" } })
})

test("a pane alone in its window: the undo breaks it back into its session under its old window name", () => {
  const p = plan({ paneId: "%3", to: { kind: "window", windowId: "@1" } })
  assert.ok(p.ok)
  assert.deepEqual(p.undo, { paneId: "%3", to: { kind: "new-window", session: "xx", name: "workers" } })
})

test("a pane that is its session's last: the undo recreates the session by name", () => {
  const p = plan({ paneId: "%5", to: { kind: "window", windowId: "@1" } })
  assert.ok(p.ok)
  assert.deepEqual(p.undo, { paneId: "%5", to: { kind: "new-session", name: "yy" } })
})

test("a pane to a new window (break-pane, exact session target, optional name)", () => {
  const p = plan({ paneId: "%2", to: { kind: "new-window", session: "yy", name: "w2" } })
  assert.ok(p.ok)
  assert.deepEqual(p.steps.map((s) => s.args), [["break-pane", "-d", "-s", "%2", "-t", "=yy:", "-n", "w2"]])
  assert.deepEqual(p.undo, { paneId: "%2", to: { kind: "window", windowId: "@1" } })
})

test("a pane or window to a new session: a placeholder window holds it, then is removed", () => {
  const p = plan({ paneId: "%2", to: { kind: "new-session", name: "fresh" } })
  assert.ok(p.ok)
  assert.deepEqual(p.steps.map((s) => s.args), [
    ["new-session", "-d", "-P", "-F", "#{session_id}\t#{window_id}", "-s", "fresh", "sleep", "600"],
    ["break-pane", "-d", "-s", "%2", "-t", "{new-session}:"],
    ["kill-window", "-t", "{new-session-window}"],
  ])
  const w = plan({ windowId: "@2", to: { kind: "new-session" } })
  assert.ok(w.ok)
  assert.deepEqual(w.steps[1]!.args, ["move-window", "-d", "-s", "@2", "-t", "{new-session}:"])
  assert.deepEqual(w.undo, { windowId: "@2", to: { kind: "session", session: "xx" } })
})

test("a window to another session (move-window); the undo moves it back, or recreates a session that ended", () => {
  const p = plan({ windowId: "@2", to: { kind: "session", session: "yy" } })
  assert.ok(p.ok)
  assert.deepEqual(p.steps.map((s) => s.args), [["move-window", "-d", "-s", "@2", "-t", "=yy:"]])
  assert.deepEqual(p.undo, { windowId: "@2", to: { kind: "session", session: "xx" } })
  const last = plan({ windowId: "@5", to: { kind: "session", session: "xx" } })
  assert.ok(last.ok)
  assert.deepEqual(last.undo, { windowId: "@5", to: { kind: "new-session", name: "yy" } })
})

test("stale, foreign and no-op targets are refused", () => {
  const cases: [unknown, number, RegExp][] = [
    [{ paneId: "%9", to: { kind: "new-session" } }, 404, /not a pi or claude agent/],
    [{ paneId: "%1", to: { kind: "window", windowId: "@9" } }, 409, /is gone/],
    [{ paneId: "%1", to: { kind: "window", windowId: "@1" } }, 409, /already in that window/],
    [{ paneId: "%3", to: { kind: "new-window", session: "xx" } }, 409, /already has a window of its own/],
    [{ paneId: "%1", to: { kind: "new-window", session: "zz" } }, 409, /session zz is gone/],
    [{ paneId: "%1", to: { kind: "new-session", name: "yy" } }, 409, /already exists/],
    [{ windowId: "@9", to: { kind: "new-session" } }, 409, /is gone/],
    [{ windowId: "@2", to: { kind: "session", session: "xx" } }, 409, /already in that session/],
  ]
  for (const [body, code, reason] of cases) {
    const p = plan(body)
    assert.ok(!p.ok, JSON.stringify(body))
    assert.equal(p.code, code, JSON.stringify(body))
    assert.match(p.reason, reason)
  }
  const notAgent = movePlan({ paneId: "%1", to: { kind: "new-session" } }, { panes, agents: new Set(["%3"]) })
  assert.ok(!notAgent.ok)
  assert.equal(notAgent.code, 404)
})

test("runMove fills the new session's ids into later steps and removes a session that never got its pane", async () => {
  const p = plan({ paneId: "%2", to: { kind: "new-session" } })
  assert.ok(p.ok)
  const calls: string[][] = []
  const ok = await runMove(p.steps, async (args) => (calls.push(args), args[0] === "new-session" ? "$7\t@70\n" : ""))
  assert.deepEqual(ok.errors, [])
  assert.deepEqual(calls[0]!.slice(0, 5), ["new-session", "-d", "-P", "-F", "#{session_id}\t#{window_id}"], "the new session's $id is captured")
  assert.deepEqual(calls.slice(1), [["break-pane", "-d", "-s", "%2", "-t", "$7:"], ["kill-window", "-t", "$7:@70"]], "the placeholder is killed by $id:@id only")
  assert.deepEqual(auditMoveArgv(ok.argv).slice(0, 3), ["tmux", "new-session", "-d"])

  const failing: string[][] = []
  const bad = await runMove(p.steps, async (args) => {
    failing.push(args)
    if (args[0] === "new-session") return "$8\t@80\n"
    if (args[0] === "break-pane") throw new Error("can't find pane")
    return ""
  })
  assert.equal(bad.errors.length, 1)
  assert.deepEqual(failing.at(-1), ["kill-session", "-t", "$8"], "the empty session is removed by id")
})

test("cleanup runs only on a session this request created, and never by a name", async () => {
  // A join that fails creates nothing, so nothing is removed.
  const join = plan({ paneId: "%1", to: { kind: "window", windowId: "@2" } })
  assert.ok(join.ok)
  const calls: string[][] = []
  const r = await runMove(join.steps, async (args) => {
    calls.push(args)
    throw new Error("no current client")
  })
  assert.equal(r.errors.length, 2)
  assert.ok(!calls.some((c) => c[0] === "kill-session" || c[0] === "kill-window"), JSON.stringify(calls))

  // A new session whose output is not an id ($N, @M) is never targeted: the later steps are skipped, not
  // sent with a guessed target, and no kill runs.
  const named = plan({ paneId: "%2", to: { kind: "new-session", name: "fresh" } })
  assert.ok(named.ok)
  const sent: string[][] = []
  const odd = await runMove(named.steps, async (args) => (sent.push(args), args[0] === "new-session" ? "fresh\twindow\n" : ""))
  assert.deepEqual(sent.map((c) => c[0]), ["new-session"])
  assert.equal(odd.errors.length, 2)
  // Every kill target in any argv is an id form, never a name.
  for (const args of [...calls, ...sent]) if (args[0]?.startsWith("kill-")) assert.match(args[2]!, /^\$\d+(:@\d+)?$/)
})

test("landed reads where the pane or window really is", () => {
  const before = { session: "xx", windowId: "@1" }
  const at = (over: Partial<(typeof panes)[number]>) => ({ ...panes[0]!, ...over })
  assert.equal(landed({ paneId: "%1", to: { kind: "window", windowId: "@2" } }, at({ windowId: "@2" }), before), true)
  assert.equal(landed({ paneId: "%1", to: { kind: "window", windowId: "@2" } }, at({}), before), false)
  assert.equal(landed({ paneId: "%1", to: { kind: "new-window", session: "xx" } }, at({ windowId: "@9" }), before), true)
  assert.equal(landed({ paneId: "%1", to: { kind: "new-session" } }, at({ session: "3" }), before), true)
  assert.equal(landed({ paneId: "%1", to: { kind: "new-session", name: "f" } }, at({ session: "3" }), before), false)
  assert.equal(landed({ windowId: "@1", to: { kind: "session", session: "yy" } }, at({ session: "yy" }), before), true)
  assert.equal(landed({ paneId: "%1", to: { kind: "new-session" } }, undefined, before), false)
})

// --- The route -----------------------------------------------------------------------------------

const SAME_ORIGIN = { origin: "http://127.0.0.1:5199", "sec-fetch-site": "same-origin", "content-type": "application/json" }

async function call(body: unknown, headers: Record<string, string> = SAME_ORIGIN) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]) as unknown as IncomingMessage
  req.method = "POST"
  req.url = "/api/move"
  req.headers = { host: "127.0.0.1:5199", "content-type": "application/json", ...headers }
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

const discovery = { sessions: [{ name: "xx", agents: [{ paneId: "%1" }, { paneId: "%2" }, { paneId: "%3" }] }, { name: "yy", agents: [{ paneId: "%5" }] }] }

test("the route: a cross-site move is refused before tmux", async () => {
  const calls: string[][] = []
  overrideMoveTmux(async (args) => (calls.push(args), PANES))
  const answer = await call({ paneId: "%1", to: { kind: "window", windowId: "@2" } }, { origin: "https://evil.example", "sec-fetch-site": "cross-site" })
  assert.equal(answer.status, 403)
  assert.deepEqual(calls, [])
  overrideMoveTmux(null)
})

test("the route: a join re-reads tmux, runs the steps, reads the result, writes one audit line and returns the undo", async () => {
  overrideWriteDiscovery(async () => discovery as never)
  const calls: string[][] = []
  let moved = false
  overrideMoveTmux(async (args) => {
    calls.push(args)
    if (args[0] === "join-pane") moved = true
    if (args[0] === "list-panes") return moved ? PANES.replace("%1\txx\t$0\t@1\t1\tthreads\t2", "%1\txx\t$0\t@2\t2\tworkers\t2") : PANES
    return ""
  })
  const answer = await call({ paneId: "%1", to: { kind: "window", windowId: "@2" } })
  assert.equal(answer.status, 200, JSON.stringify(answer.body))
  assert.deepEqual(answer.body, { status: "ok", paneId: "%1", windowId: "@2", session: "xx", window: 2, windowName: "workers", undo: { paneId: "%1", to: { kind: "window", windowId: "@1" } } })
  assert.deepEqual(calls.map((c) => c[0]), ["list-panes", "join-pane", "select-layout", "list-panes"])
  const last = readFileSync(process.env.PI_VIEWER_AUDIT_FILE!, "utf8").trim().split("\n").map((l) => JSON.parse(l)).at(-1)
  assert.equal(last.route, "/api/move")
  assert.equal(last.paneId, "%1")
  assert.equal(last.outcome.status, "ok")
  assert.deepEqual(last.argv.slice(0, 2), ["tmux", "join-pane"])
  overrideMoveTmux(null)
  overrideWriteDiscovery(null)
})

test("the route: a move that did not land is a 502 with an audit line, even when tmux exited 0", async () => {
  overrideWriteDiscovery(async () => discovery as never)
  overrideMoveTmux(async (args) => (args[0] === "list-panes" ? PANES : ""))
  const answer = await call({ paneId: "%1", to: { kind: "window", windowId: "@2" } })
  assert.equal(answer.status, 502)
  assert.match(answer.body.error, /did not land/)
  const last = readFileSync(process.env.PI_VIEWER_AUDIT_FILE!, "utf8").trim().split("\n").map((l) => JSON.parse(l)).at(-1)
  assert.equal(last.outcome.status, "failed")
  overrideMoveTmux(null)
  overrideWriteDiscovery(null)
})

test("the route: a pane that is not a listed agent is a 404 and nothing moves", async () => {
  overrideWriteDiscovery(async () => ({ sessions: [] }) as never)
  const calls: string[][] = []
  overrideMoveTmux(async (args) => (calls.push(args), PANES))
  const answer = await call({ paneId: "%1", to: { kind: "new-session" } })
  assert.equal(answer.status, 404)
  assert.deepEqual(calls.map((c) => c[0]), ["list-panes"])
  overrideMoveTmux(null)
  overrideWriteDiscovery(null)
})
