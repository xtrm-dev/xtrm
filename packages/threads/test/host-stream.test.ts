import assert from "node:assert/strict"
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import { reconnectDelay } from "../src/lib/host-stream.ts"
import { applyHostDelta, diffHostSnapshot } from "../src/shared/host-stream.ts"
import type { SessionsPayload, ViewerAgent, ViewerSession } from "../src/shared/types.ts"

const scratch = mkdtempSync(join(tmpdir(), "threads-stream-"))
process.env.PI_VIEWER_TMUX_SOCKET = join(scratch, "absent.sock")
process.env.PI_VIEWER_HOST_ID = "test-host"
const { handleApi, resetDiscovery, seedDiscovery } = await import("../server/api.ts")
test.after(() => rmSync(scratch, { recursive: true, force: true }))

function agent(paneId: string): ViewerAgent {
  return {
    paneId, id: paneId, name: paneId, panePid: 20, piPid: 21, windowIndex: 1, paneIndex: Number(paneId.slice(1)),
    windowId: "@1", windowName: "main", tmuxSession: "same", provider: "pi", role: null, title: "", cwd: scratch,
    sessionFile: null, sessionId: null, sessionName: null, model: null, thinkingLevel: null, modifiedAt: 0,
    lastWriteAt: 0, eventCount: 0, status: "waiting", statusNote: null,
  }
}

function session(agents: ViewerAgent[]): ViewerSession {
  return { name: "same", host: "test-host", tmuxServer: "/fixture/default.sock", serverId: "41:/fixture/default.sock", defaultSocket: true, capturedAt: 10, agents }
}

test("the host delta replaces changed agents, removes panes, and carries the current parent map", () => {
  const first: SessionsPayload = { localHostId: "test-host", capturedAt: 10, sessions: [session([agent("%1"), agent("%2"), agent("%3")])] }
  const next: SessionsPayload = {
    ...first,
    capturedAt: 11,
    sessions: [{ ...session([{ ...agent("%1"), status: "working" }, agent("%2")]), capturedAt: 11 }],
    parentPanes: { "%7": { paneId: "%7", session: "shell", command: "zsh", windowName: "shell" } },
  }
  const delta = diffHostSnapshot(first, next)
  assert.ok(delta)
  assert.deepEqual(delta.sessions[0].upsert.map((entry) => entry.paneId), ["%1"])
  assert.deepEqual(delta.sessions[0].remove, ["%3"])
  assert.deepEqual(applyHostDelta(first, delta), { ...next, error: undefined })
  assert.equal(diffHostSnapshot(next, { ...next, capturedAt: 12 }), null)
})

test("reconnect backoff is jittered, grows and stays below 30 seconds", () => {
  assert.equal(reconnectDelay(0, 0), 1000)
  assert.equal(reconnectDelay(0, 0.5), 1100)
  assert.equal(reconnectDelay(3, 0), 8000)
  assert.equal(reconnectDelay(99, 0.8), 29_000)
  assert.equal(reconnectDelay(99, 1), 30_000)
})

test("one viewer receives a snapshot, scoped thread deltas and a clean replacement connection", async (t) => {
  const file = join(scratch, "fixture.jsonl")
  const record = (id: string, text: string, at: number) => JSON.stringify({
    type: "message", id, timestamp: at, message: { role: "user", timestamp: at, content: [{ type: "text", text }] },
  }) + "\n"
  writeFileSync(file, record("a", "initial stream message", 100))
  const pane = { ...agent("%1"), sessionFile: file, eventCount: 1 }
  seedDiscovery({ sessions: [session([pane, agent("%2")])] })
  const server = createServer((req, res) => void handleApi(req, res))
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const aborted = new AbortController()
  t.after(() => {
    aborted.abort()
    resetDiscovery()
    return new Promise<void>((resolve) => server.close(() => resolve()))
  })
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const host = await (await fetch(origin + "/api/host")).json()
  assert.equal(host.id, "test-host")
  assert.equal(host.protocol, 1)

  async function connect(resume?: { cursor: number; revision: string }) {
    const query = new URLSearchParams({ viewer: "browser", p: "%1", session: "same" })
    if (resume) {
      query.set("since", String(resume.cursor))
      query.set("revision", resume.revision)
    }
    const response = await fetch(origin + `/api/stream?${query}`, { signal: aborted.signal })
    assert.equal(response.status, 200)
    assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/)
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    let buffered = ""
    return {
      reader,
      async next() {
        while (!buffered.includes("\n\n")) {
          const part = await reader.read()
          assert.ok(!part.done, "expected another stream event")
          buffered += decoder.decode(part.value, { stream: true })
        }
        const end = buffered.indexOf("\n\n")
        const [type, data] = buffered.slice(0, end).split("\n")
        buffered = buffered.slice(end + 2)
        return { type: type.slice(7), data: JSON.parse(data.slice(6)) }
      },
    }
  }
  const first = await connect()
  assert.equal((await first.next()).type, "snapshot")
  const initial = await first.next()
  assert.equal(initial.type, "thread")
  assert.equal(initial.data.events[0].text, "initial stream message")
  assert.equal(initial.data.full, true)
  assert.equal(initial.data.agents, undefined, "agents come from the inventory event")

  appendFileSync(file, record("b", "next stream message", 200))
  seedDiscovery({ sessions: [{ ...session([{ ...pane, eventCount: 2, modifiedAt: Date.now() }, agent("%2")]), capturedAt: 20 }] })
  const change = await first.next()
  assert.equal(change.type, "agents")
  assert.deepEqual(change.data.sessions[0].upsert.map((entry: ViewerAgent) => entry.paneId), ["%1"])
  const delta = await first.next()
  assert.equal(delta.type, "thread")
  assert.deepEqual(delta.data.events.map((event: { text: string }) => event.text), ["next stream message"])

  const replacement = await connect(initial.data)
  assert.equal((await replacement.next()).type, "snapshot")
  const resumed = await replacement.next()
  assert.equal(resumed.type, "thread")
  assert.equal(resumed.data.full, false)
  assert.deepEqual(resumed.data.events.map((event: { text: string }) => event.text), ["next stream message"])
  const health = await (await fetch(origin + "/api/health")).json()
  assert.equal(health.streams, 1)
  await replacement.reader.cancel()
})
