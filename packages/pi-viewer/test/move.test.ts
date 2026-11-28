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

test("a pane to a new window: break-pane targets the session by its $id, never its name", () => {
  const p = plan({ paneId: "%2", to: { kind: "new-window", session: "yy", name: "w2" } })
  assert.ok(p.ok)
  assert.deepEqual(p.steps.map((s) => s.args), [["break-pane", "-d", "-s", "%2", "-t", "$1:", "-n", "w2"]])
  assert.deepEqual(p.undo, { paneId: "%2", to: { kind: "window", windowId: "@1" } })
})

test("a window to another session: move-window targets the session by its $id; the undo moves it back, or recreates a session that ended", () => {
  const p = plan({ windowId: "@2", to: { kind: "session", session: "yy" } })
  assert.ok(p.ok)
  assert.deepEqual(p.steps.map((s) => s.args), [["move-window", "-d", "-s", "@2", "-t", "$1:"]])
  assert.deepEqual(p.undo, { windowId: "@2", to: { kind: "session", session: "xx" } })
  const last = plan({ windowId: "@5", to: { kind: "session", session: "xx" } })
  assert.ok(last.ok)
  assert.deepEqual(last.undo, { windowId: "@5", to: { kind: "new-session", name: "yy" } })
})

test("a leading target sigil or dash on a session or window name is refused (#531 review)", () => {
  for (const sigil of ["=", "+", "%", "@", "$", "-"]) {
    for (const body of [
      { paneId: "%1", to: { kind: "new-window", session: `${sigil}7` } },
      { paneId: "%1", to: { kind: "new-window", session: "xx", name: `${sigil}w` } },
      { windowId: "@2", to: { kind: "session", session: `${sigil}7` } },
      { windowId: "@2", to: { kind: "new-session", name: `${sigil}7` } },
    ]) {
      const r = plan(body)
      assert.ok(!r.ok, JSON.stringify(body))
      assert.equal(r.code, 400, JSON.stringify(body))
    }
  }
  // A session literally named "7$" (sigil not leading) is a name, and it is still targeted by its $id.
  const odd = parsePanes("%1\txx\t$0\t@1\t1\tthreads\t2\n%9\t7$\t$4\t@9\t1\tw\t1")
  const r = movePlan({ paneId: "%1", to: { kind: "new-window", session: "7$" } }, { panes: odd, agents })
  assert.ok(r.ok, JSON.stringify(r))
  assert.deepEqual(r.steps[0]!.args.slice(-2), ["-t", "$4:"])
})

test("an undo never carries a name the route would refuse: a source session named with a sigil is recreated unnamed", () => {
  const odd = parsePanes("%1\t$weird\t$3\t@1\t1\t-w\t1\n%2\txx\t$0\t@2\t1\tthreads\t1")
  const r = movePlan({ paneId: "%1", to: { kind: "window", windowId: "@2" } }, { panes: odd, agents: new Set(["%1", "%2"]) })
  assert.ok(r.ok)
  assert.deepEqual(r.undo, { paneId: "%1", to: { kind: "new-session" } })
  assert.equal(typeof parseMove(r.undo), "object", "the undo body passes the route's own validation")
})

test("a new session: typed references, filled from this request's own $id and @id only", () => {
  const p = plan({ paneId: "%2", to: { kind: "new-session", name: "fresh" } })
  assert.ok(p.ok)
  assert.deepEqual(p.steps.map((s) => s.args), [
    ["new-session", "-d", "-P", "-F", "#{session_id}\t#{window_id}", "-s", "fresh", "sleep", "600"],
    ["break-pane", "-d", "-s", "%2", "-t", { newSession: "target" }],
    ["kill-window", "-t", { newSession: "placeholder" }],
  ])
  const w = plan({ windowId: "@2", to: { kind: "new-session" } })
  assert.ok(w.ok)
  assert.deepEqual(w.steps[1]!.args, ["move-window", "-d", "-s", "@2", "-t", { newSession: "target" }])
  assert.deepEqual(w.undo, { windowId: "@2", to: { kind: "session", session: "xx" } })
})

test("a user name that looks like a reference is passed as it is, never filled in (#531 review)", async () => {
  const p = plan({ paneId: "%2", to: { kind: "new-session", name: "{new-session}" } })
  assert.ok(p.ok)
  const calls: string[][] = []
  await runMove(p.steps, async (args) => (calls.push(args), args[0] === "new-session" ? "$7\t@70\n" : ""))
  assert.deepEqual(calls[0]!.slice(5, 7), ["-s", "{new-session}"])
  assert.deepEqual(calls.slice(1), [["break-pane", "-d", "-s", "%2", "-t", "$7:"], ["kill-window", "-t", "$7:@70"]])
})

/** A tmux stand-in: list-panes answers from `state`, other calls run `on` (which may throw). */
function fakeTmux(state: () => string, on: (args: string[]) => string = () => "") {
  const calls: string[][] = []
  const run = async (args: string[]) => {
    calls.push(args)
    if (args[0] === "list-panes") return state()
    return on(args)
  }
  return { calls, run }
}

test("a step that exits non-zero after the pane landed in the new session: only the placeholder goes, never the session (#531 HIGH)", async () => {
  const p = plan({ paneId: "%2", to: { kind: "new-session" } })
  assert.ok(p.ok)
  // break-pane does its work, then a hook makes it exit 1; the pane is in $8 next to the placeholder @80.
  const t = fakeTmux(
    () => "%80\t3\t$8\t@80\t1\tsleep\t1\n%2\t3\t$8\t@81\t2\tpi\t1\n%1\txx\t$0\t@1\t1\tthreads\t1",
    (args) => {
      if (args[0] === "new-session") return "$8\t@80\n"
      if (args[0] === "break-pane") throw new Error("no current client")
      return ""
    },
  )
  const r = await runMove(p.steps, t.run)
  assert.ok(!t.calls.some((c) => c[0] === "kill-session"), JSON.stringify(t.calls))
  assert.deepEqual(t.calls.at(-1), ["kill-window", "-t", "$8:@80"], "only the placeholder is removed")
  assert.equal(r.errors.length, 1)
})

test("a step that failed and left the new session holding only the placeholder: that session is removed by $id", async () => {
  const p = plan({ paneId: "%2", to: { kind: "new-session" } })
  assert.ok(p.ok)
  const t = fakeTmux(
    () => "%80\t3\t$8\t@80\t1\tsleep\t1\n%2\txx\t$0\t@1\t1\tthreads\t2",
    (args) => {
      if (args[0] === "new-session") return "$8\t@80\n"
      if (args[0] === "break-pane") throw new Error("can't find pane")
      return ""
    },
  )
  await runMove(p.steps, t.run)
  assert.deepEqual(t.calls.at(-1), ["kill-session", "-t", "$8"])
  assert.ok(!t.calls.some((c) => c[0] === "kill-window"), "the placeholder step never ran after the failure")
})

test("a new session that cannot be read again is left as it is: nothing is killed blind", async () => {
  const p = plan({ paneId: "%2", to: { kind: "new-session" } })
  assert.ok(p.ok)
  const calls: string[][] = []
  const r = await runMove(p.steps, async (args) => {
    calls.push(args)
    if (args[0] === "new-session") return "$8\t@80\n"
    throw new Error("server busy")
  })
  assert.ok(!calls.some((c) => c[0].startsWith("kill-")), JSON.stringify(calls))
  assert.match(r.errors.at(-1)!, /left \$8 as it is/)
})

test("a failed step stops the move: a failed join-pane runs no select-layout, and creates nothing to clean up", async () => {
  const join = plan({ paneId: "%1", to: { kind: "window", windowId: "@2" } })
  assert.ok(join.ok)
  const calls: string[][] = []
  const r = await runMove(join.steps, async (args) => {
    calls.push(args)
    throw new Error("can't join")
  })
  assert.deepEqual(calls.map((c) => c[0]), ["join-pane"])
  assert.equal(r.errors.length, 1)

  // A new-session output that is not in id form: nothing later is sent with a guessed target, nothing is killed.
  const named = plan({ paneId: "%2", to: { kind: "new-session", name: "fresh" } })
  assert.ok(named.ok)
  const sent: string[][] = []
  const odd = await runMove(named.steps, async (args) => (sent.push(args), args[0] === "new-session" ? "fresh\twindow\n" : ""))
  assert.deepEqual(sent.map((c) => c[0]), ["new-session"])
  assert.match(odd.errors[0]!, /ids are unknown/)
})

test("the audit argv is one flat list with ';' between tmux calls", () => {
  assert.deepEqual(auditMoveArgv([["join-pane", "-d"], ["select-layout", "tiled"]]), ["tmux", "join-pane", "-d", ";", "tmux", "select-layout", "tiled"])
})

test("landed: a sole pane broken into another session keeps its window id and still lands (#531 delta review)", () => {
  const before = { session: "yy", windowId: "@5" }
  const at = (over: Partial<(typeof panes)[number]>) => ({ ...panes[3]!, ...over })
  const toXx = { paneId: "%5", to: { kind: "new-window" as const, session: "xx" } }
  assert.equal(landed(toXx, at({ session: "xx", windowId: "@5" }), before), true, "same @N, other session: landed")
  assert.equal(landed(toXx, at({ session: "xx", windowId: "@9" }), before), true, "new @N: landed")
  assert.equal(landed(toXx, at({}), before), false, "still in yy: not landed")
  // The normal case: a pane that shared its window breaks out in the same session and gets a new @N.
  const same = { paneId: "%1", to: { kind: "new-window" as const, session: "xx" } }
  assert.equal(landed(same, { ...panes[0]!, windowId: "@9" }, { session: "xx", windowId: "@1" }), true)
  assert.equal(landed(same, panes[0]!, { session: "xx", windowId: "@1" }), false, "same session and same @N: did not move")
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

test("the route: landed despite a non-zero exit is a success with a warning (#531 review)", async () => {
  overrideWriteDiscovery(async () => discovery as never)
  let moved = false
  overrideMoveTmux(async (args) => {
    if (args[0] === "join-pane") {
      moved = true
      throw new Error("no current client")
    }
    if (args[0] === "list-panes") return moved ? PANES.replace("%1\txx\t$0\t@1\t1\tthreads\t2", "%1\txx\t$0\t@2\t2\tworkers\t2") : PANES
    return ""
  })
  const answer = await call({ paneId: "%1", to: { kind: "window", windowId: "@2" } })
  assert.equal(answer.status, 200, JSON.stringify(answer.body))
  assert.equal(answer.body.windowId, "@2")
  assert.match(answer.body.warnings[0], /no current client/)
  const last = readFileSync(process.env.PI_VIEWER_AUDIT_FILE!, "utf8").trim().split("\n").map((l) => JSON.parse(l)).at(-1)
  assert.equal(last.outcome.status, "ok")
  assert.match(last.outcome.summary, /tmux reported: join-pane: no current client/)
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
