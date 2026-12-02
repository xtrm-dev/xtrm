import assert from "node:assert/strict"
import { appendFileSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import { cachedKeys, cachedThread, releaseIdleThreadCaches, threadCacheKey } from "../server/thread-cache.ts"
import type { ThreadPayload, ViewerAgent } from "../src/shared/types.ts"

/**
 * XTRM-1260: a pane-scoped thread normalizes only the panes it shows, and the projections it built are
 * released when nobody asks for them. Both are memory properties, so they are asserted through the
 * cache's own key surface rather than through a heap measurement.
 */

const T0 = 1_700_000_000_000

function line(value: unknown): string {
  return `${JSON.stringify(value)}\n`
}

function header(): string {
  return (
    line({ type: "session", version: 3, id: "s", timestamp: new Date(T0).toISOString(), cwd: "/tmp" }) +
    line({ type: "session_info", id: "si", parentId: null, timestamp: new Date(T0).toISOString(), name: "x" })
  )
}

function turn(prefix: string, index: number, lane: number): string {
  const id = `${prefix}u${index}`
  const at = T0 + index * 10_000 + lane * 3_000
  return (
    line({ type: "message", id, parentId: index ? `${prefix}a${index - 1}` : null, timestamp: new Date(at).toISOString(), message: { role: "user", content: [{ type: "text", text: `${prefix} question ${index}` }], timestamp: at } }) +
    line({ type: "message", id: `${prefix}a${index}`, parentId: id, timestamp: new Date(at + 1_000).toISOString(), message: { role: "assistant", content: [{ type: "text", text: `${prefix} answer ${index}` }], stopReason: "stop", timestamp: at + 1_000 } })
  )
}

interface Agent {
  id: string
  file: string
  count: number
  modifiedAt: number
  prefix: string
  lane: number
}

function agentOf(agent: Agent): ViewerAgent {
  return {
    id: agent.id,
    paneId: agent.id,
    panePid: 1,
    piPid: null,
    tmuxSession: "retention",
    windowIndex: 1,
    windowId: "@1",
    windowName: "w1",
    paneIndex: 1,
    name: `agent-${agent.id}`,
    title: `agent-${agent.id}`,
    cwd: "/tmp",
    role: null,
    sessionFile: agent.file,
    sessionId: agent.id,
    sessionName: `agent-${agent.id}`,
    provider: "pi",
    model: null,
    thinkingLevel: null,
    modifiedAt: agent.modifiedAt,
    lastWriteAt: agent.modifiedAt,
    eventCount: agent.count,
    status: "idle",
    statusNote: null,
  }
}

function fixture(turns: number): { agents: Agent[]; bodies: ViewerAgent[] } {
  const dir = mkdtempSync(join(tmpdir(), "threads-retention-"))
  const agents: Agent[] = []
  for (const [index, prefix] of ["a", "b", "c"].entries()) {
    const file = join(dir, `${prefix}.jsonl`)
    let text = header()
    for (let turnIndex = 0; turnIndex < turns; turnIndex += 1) text += turn(prefix, turnIndex, index)
    writeFileSync(file, text)
    const modifiedAt = Date.now()
    agents.push({ id: `%${index + 1}`, file, count: 2 + turns * 2, modifiedAt, prefix, lane: index })
  }
  return { agents, bodies: agents.map(agentOf) }
}

function session(name: string, bodies: ViewerAgent[]) {
  return { name, serverId: "s", agents: bodies, version: "v", capturedAt: Date.now() }
}

function texts(payload: ThreadPayload): string[] {
  return payload.events.map((event) => event.text ?? event.summary)
}

test("a pane-scoped thread normalizes only the panes it shows", () => {
  const fix = fixture(6)
  const s = session("width", fix.bodies)
  const scoped = cachedThread(s, { scope: "branch", agentIds: ["%1"] })
  assert.ok(scoped.events.length > 0, "the pane's own thread is there")
  assert.ok(scoped.events.every((event) => event.agentId === "%1"))
  assert.deepEqual(cachedKeys().agents, ["%1"], "no projection is built for the panes out of scope")

  cachedThread(s, { scope: "branch" })
  assert.deepEqual(cachedKeys().agents.sort(), ["%1", "%2", "%3"], "a whole-session request still builds every agent")
})

test("an unnormalized pane's change still moves the session clock", () => {
  const fix = fixture(4)
  const s = session("clock", fix.bodies)
  const first = cachedThread(s, { scope: "branch", agentIds: ["%1"] })
  const quiet = cachedThread(s, { scope: "branch", agentIds: ["%1"], since: first.cursor, revision: first.revision })
  assert.equal(quiet.unchanged, true)
  assert.equal(quiet.cursor, first.cursor)

  appendFileSync(fix.agents[1].file, turn("b", 4, fix.agents[1].lane))
  const future = new Date(Date.now() + 2_000)
  utimesSync(fix.agents[1].file, future, future)
  fix.bodies[1] = agentOf({ ...fix.agents[1], modifiedAt: future.getTime(), count: fix.agents[1].count + 2 })
  const moved = cachedThread(s, { scope: "branch", agentIds: ["%1"], since: first.cursor, revision: first.revision })
  assert.equal(moved.unchanged, true, "another pane's turn is not this pane's thread")
  assert.ok(moved.cursor > first.cursor, "but the session clock still advances")
  assert.equal(moved.reset, undefined)
})

test("released projections rebuild from the retained window, not from scratch", () => {
  const fix = fixture(5)
  const s = session("release", fix.bodies)
  const key = threadCacheKey(s)
  const before = cachedThread(s, { scope: "branch", agentIds: ["%1"] })
  assert.ok(cachedKeys().sessions.includes(key))

  const released = releaseIdleThreadCaches(Date.now() + 60_000, 0)
  assert.ok(released.includes(key), "the idle session's projections are gone")
  assert.deepEqual(cachedKeys().sessions.filter((session) => session === key), [])

  const after = cachedThread(s, { scope: "branch", agentIds: ["%1"] })
  assert.deepEqual(texts(after), texts(before), "the same thread comes back")
  assert.ok(cachedKeys().sessions.includes(key))
})

test("a projection still in use survives the grace", () => {
  const fix = fixture(3)
  const s = session("grace", fix.bodies)
  const key = threadCacheKey(s)
  cachedThread(s, { scope: "branch" })
  assert.ok(!releaseIdleThreadCaches(Date.now(), 300_000).includes(key), "a fresh projection stays")
  assert.ok(cachedKeys().sessions.includes(key))
  cachedThread(s, { scope: "branch" })
  assert.ok(releaseIdleThreadCaches(Date.now() + 300_001, 300_000).includes(key), "after the grace it goes")
  assert.ok(!cachedKeys().sessions.includes(key))
})
