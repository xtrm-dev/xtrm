/**
 * XTRM-1140: two private tmux servers, one session and pane id, no ambiguity.
 *
 * The live half runs real tmux servers on real sockets, because the collision this test guards
 * against (both servers calling their first pane %0) only appears when tmux ids come from tmux.
 * The probe runs in a child process: server modules fix the socket list when they load, so one
 * process cannot answer for one configuration and then another.
 */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import { parseScope, resolveScope } from "../src/lib/scope.ts"
import type { ViewerSession } from "../src/shared/types.ts"

const probe = new URL("./fixtures/host-isolation-probe.mjs", import.meta.url).pathname

interface ProbeAgent { id: string; paneId: string; key: string | null; epoch: string | null }
interface ProbeSession {
  name: string
  host: string | null
  serverId: string
  generation: string | null
  threadKey: string
  readKey: string
  agents: ProbeAgent[]
}
interface Probe { error: string | null; sessions: ProbeSession[] }

const hasTmux = spawnSync("tmux", ["-V"], { encoding: "utf8" }).status === 0
const hasBash = spawnSync("bash", ["-c", "true"]).status === 0

/** A pane that discovery reads as a pi agent: the process name must be `pi`, the id comes from tmux. */
function startServer(socket: string, cwd: string): void {
  const started = spawnSync("tmux", ["-S", socket, "-f", "/dev/null", "new-session", "-d", "-s", "same", "-c", cwd, "bash -c 'exec -a pi sleep 600'"])
  assert.equal(started.status, 0, started.stderr?.toString())
}

/** The session directory name pi derives from a cwd (server/discover.ts, server/specialists.ts). */
function sessionsDir(cwd: string): string {
  return `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`
}

function transcript(root: string, pane: string, peer: string): string {
  const dir = join(root, "home", ".pi", "agent", "sessions", sessionsDir(pane))
  mkdirSync(dir, { recursive: true })
  const rows = [
    { type: "session", id: `s-${peer}`, version: 3, timestamp: "2025-01-01T00:00:00Z", cwd: pane },
    { type: "session_info", id: "si", parentId: null, timestamp: "2025-01-01T00:00:01Z", name: peer },
    { type: "message", id: "u1", parentId: null, timestamp: "2025-01-01T00:00:02Z", message: { role: "user", content: [{ type: "text", text: `${peer} question` }], timestamp: 1735689602000 } },
    { type: "message", id: "a1", parentId: "u1", timestamp: "2025-01-01T00:00:03Z", message: { role: "assistant", content: [{ type: "text", text: `${peer} answer` }], stopReason: "stop", timestamp: 1735689603000 } },
  ]
  const file = join(dir, `${peer}.jsonl`)
  writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`)
  return pane
}

function discover(root: string, primary: string, sockets: string[]): Probe {
  const result = spawnSync(process.execPath, [probe], {
    encoding: "utf8",
    env: {
      ...process.env,
      HOME: join(root, "home"),
      PI_VIEWER_TMUX_SOCKET: primary,
      PI_VIEWER_TMUX_SOCKETS: JSON.stringify(sockets),
      PI_VIEWER_HOST_ID: "test-host",
      PI_VIEWER_READ_ONLY: "1",
    },
  })
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout) as Probe
}

test("two servers with the same session and pane id keep separate identities across a restart", async (t) => {
  if (!hasTmux || !hasBash) return t.skip("tmux or bash is unavailable")
  const root = mkdtempSync(join(tmpdir(), "threads-two-sockets-"))
  const first = join(root, "a.sock")
  const second = join(root, "b.sock")
  const paneA = transcript(root, join(root, "pane-a"), "peer-a")
  const paneB = transcript(root, join(root, "pane-b"), "peer-b")
  t.after(() => {
    spawnSync("tmux", ["-S", first, "kill-server"])
    spawnSync("tmux", ["-S", second, "kill-server"])
  })

  startServer(first, paneA)
  startServer(second, paneB)

  const before = discover(root, first, [first, second])
  assert.equal(before.error, null)
  assert.equal(before.sessions.length, 2)
  const [a, b] = before.sessions
  assert.equal(a.name, "same")
  assert.equal(b.name, "same")
  // The collision this stage exists for: both servers hand out %0.
  assert.equal(a.agents[0].paneId, "%0")
  assert.equal(b.agents[0].paneId, "%0")
  assert.notEqual(a.serverId, b.serverId)
  assert.notEqual(a.agents[0].key, b.agents[0].key)
  assert.notEqual(a.threadKey, b.threadKey)
  assert.notEqual(a.readKey, b.readKey)

  // Restart the first server: a new process, the same socket, so the same identity.
  assert.equal(spawnSync("tmux", ["-S", first, "kill-server"]).status, 0)
  startServer(first, paneA)
  const after = discover(root, first, [first, second])
  assert.equal(after.sessions.length, 2)
  const restarted = after.sessions.find((session) => session.serverId === a.serverId)
  const untouched = after.sessions.find((session) => session.serverId === b.serverId)
  assert.ok(restarted)
  assert.ok(untouched)
  assert.equal(restarted.agents[0].paneId, "%0")
  assert.equal(restarted.agents[0].key, a.agents[0].key)
  assert.notEqual(restarted.readKey, a.readKey, "a restart is a different pane instance, so it starts unread")
  assert.notEqual(restarted.threadKey, a.threadKey, "a restart starts the projection from the new pane's own transcripts")
  assert.notEqual(restarted.generation, a.generation)
  assert.equal(untouched.generation, b.generation)
})

test("a legacy link without host or socket never adopts another server", () => {
  const legacy = parseScope("?s=same")
  assert.ok(legacy)
  assert.equal(legacy.tmuxServer, undefined)
  assert.equal(legacy.host, undefined)
  const sessions = [
    // `defaultSocket` tells the resolver which server a link may name without saying so: only the
    // default one. A secondary server that also claimed the default would make this test say nothing.
    { name: "same", host: "test-host", serverId: "/tmux/default", tmuxServer: "/tmux/default", defaultSocket: true, agents: [pane("%0")] },
    { name: "same", host: "test-host", serverId: "/tmux/secondary", tmuxServer: "/tmux/secondary", defaultSocket: false, agents: [pane("%0")] },
  ] as unknown as ViewerSession[]
  // The scope keeps no location: it never starts pointing at the second server by accident.
  const resolved = resolveScope(legacy, sessions)
  assert.equal(resolved?.session, "same")
  assert.equal(resolved?.tmuxServer, undefined)
  // A scope that does name a server stays on it, even though the two panes share an id.
  const named = parseScope("?t=%2Ftmux%2Fsecondary&s=same&p=%250")
  assert.equal(named?.tmuxServer, "/tmux/secondary")
  const onSecondary = resolveScope(named, sessions)
  assert.equal(onSecondary?.tmuxServer, "/tmux/secondary")
})

function pane(paneId: string) {
  return { id: paneId, paneId, session: "same", windowIndex: 0, windowId: "@0", name: paneId, status: "idle", kind: "pi" }
}
