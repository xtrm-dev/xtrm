import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type Server } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

import type { SpecialistActivation } from "../src/shared/specialists.ts"
import {
  actionForPid,
  applyHostStatus,
  callControl,
  controlDir,
  controlHostForPid,
  finalizeHostStatus,
  listControlHosts,
  overlayRows,
  procStartOf,
  resetControlCache,
  statusForPid,
} from "../server/specialists-control.ts"
import type { ViewerAgent, ViewerSession } from "../src/shared/types.ts"

/** A host that answers one request per connection, exactly like the runtime's server. */
async function fakeHost(socketPath: string, reply: (request: Record<string, unknown>) => unknown): Promise<Server> {
  const server = createServer((socket) => {
    let buffer = ""
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8")
      const index = buffer.indexOf("\n")
      if (index === -1) return
      const request = JSON.parse(buffer.slice(0, index)) as Record<string, unknown>
      socket.end(JSON.stringify(reply(request)) + "\n")
    })
  })
  await new Promise<void>((resolve) => server.listen(socketPath, resolve))
  return server
}

function dir(): string {
  return mkdtempSync(join(tmpdir(), "spctl-"))
}

function rawRow(overrides: Partial<SpecialistActivation> = {}): SpecialistActivation {
  return {
    id: "act:9a61d0c4-341",
    specialist: "executor",
    work: "CORE-2834",
    phase: "running",
    dispatchedAt: 1_000,
    lastActivityAt: 2_000,
    askedAt: null,
    askKind: null,
    sessionFile: null,
    sessionId: null,
    worktree: null,
    model: null,
    thinkingLevel: null,
    turns: 0,
    tokens: null,
    resultStatus: null,
    note: null,
    ...overrides,
  }
}

test("the control directory follows the runtime's resolution order", () => {
  assert.equal(controlDir({ SPECIALISTS_CONTROL_DIR: "/tmp/x" } as NodeJS.ProcessEnv), "/tmp/x")
  assert.equal(controlDir({ XDG_STATE_HOME: "/tmp/state" } as NodeJS.ProcessEnv), "/tmp/state/specialists/control")
})

test("a request and its answer cross one socket, and a silent host times out", async () => {
  const home = dir()
  const socketPath = join(home, "s.sock")
  const server = await fakeHost(socketPath, (request) =>
    request.op === "status" ? { ok: true, op: "status", data: { activations: [], asks: [] } } : { ok: false, error: { code: "unknown_op", message: "no" } },
  )
  try {
    const answer = await callControl(socketPath, { op: "status" }, 1_000)
    assert.equal(answer.ok, true)
    assert.deepEqual(answer.data, { activations: [], asks: [] })
    const refused = await callControl(socketPath, { op: "nope" }, 1_000)
    assert.equal(refused.ok, false)
    assert.equal(refused.error?.code, "unknown_op")
  } finally {
    server.close()
    rmSync(home, { recursive: true, force: true })
  }

  const silent = dir()
  const silentSocket = join(silent, "silent.sock")
  const mute = createServer(() => {
    // accept and never answer
  })
  await new Promise<void>((resolve) => mute.listen(silentSocket, resolve))
  try {
    const started = Date.now()
    const answer = await callControl(silentSocket, { op: "status" }, 120)
    assert.equal(answer.ok, false)
    assert.equal(answer.error?.code, "internal")
    // The request was written, so the mutation may still apply: the caller must say unknown, not refused.
    assert.equal(answer.outcome, "unknown")
    assert.ok(Date.now() - started < 2_000)
  } finally {
    mute.close()
    rmSync(silent, { recursive: true, force: true })
  }
})

test("a reply that is valid JSON but not a response is unreadable too", async () => {
  for (const reply of ["null", "\"ok\"", "7", "[]", "{\"ok\":\"yes\"}"]) {
    const home = dir()
    const socketPath = join(home, "shape.sock")
    const server = createServer((connection) => {
      connection.once("data", () => connection.end(reply))
    })
    await new Promise<void>((resolve) => server.listen(socketPath, resolve))
    try {
      const answer = await callControl(socketPath, { op: "stop", activation_id: "act:1" }, 1_000)
      assert.equal(answer.ok, false, reply)
      assert.equal(answer.error?.code, "internal", reply)
      assert.equal(answer.outcome, "unknown", reply)
    } finally {
      server.close()
      rmSync(home, { recursive: true, force: true })
    }
  }
})

test("a host that answers with unreadable bytes is still an unknown outcome", async () => {
  const home = dir()
  const socketPath = join(home, "garbled.sock")
  const garbled = createServer((connection) => {
    connection.once("data", () => connection.end("{ not json"))
  })
  await new Promise<void>((resolve) => garbled.listen(socketPath, resolve))
  try {
    const answer = await callControl(socketPath, { op: "stop", activation_id: "act:1" }, 1_000)
    assert.equal(answer.ok, false)
    assert.equal(answer.error?.code, "internal")
    // The request reached the host; an unreadable reply cannot prove the mutation did not apply.
    assert.equal(answer.outcome, "unknown")
  } finally {
    garbled.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test("a socket that was never reached is a plain failure, not an unknown outcome", async () => {
  const home = dir()
  try {
    const answer = await callControl(join(home, "absent.sock"), { op: "stop", activation_id: "act:1" }, 120)
    assert.equal(answer.ok, false)
    assert.equal(answer.outcome, undefined)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("a record is live only when its pid and start tick still match a listening socket", async () => {
  const home = dir()
  const socketPath = join(home, "3141592.sock")
  const server = await fakeHost(socketPath, () => ({ ok: true, op: "ping", data: {} }))
  const start = procStartOf(process.pid)
  try {
    const write = (pid: number, procStart: number) =>
      writeFileSync(
        join(home, `${pid}.json`),
        JSON.stringify({ v: 1, pid, proc_start: procStart, cwd: "/tmp", started_at: 1, package_version: "1", socket: socketPath }),
        { mode: 0o600 },
      )
    write(process.pid, start)
    write(3141592, start + 1)
    const hosts = listControlHosts(home)
    assert.equal(hosts.length, 2)
    assert.equal(hosts[0]?.pid, process.pid)
    assert.equal(hosts[0]?.live, true)
    assert.equal(hosts.find((host) => host.pid === 3141592)?.live, false)
    assert.equal(controlHostForPid(3141592, home), undefined)
    assert.equal(controlHostForPid(process.pid, home)?.socket, socketPath)
  } finally {
    server.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test("the host's state replaces the transcript reading, and its ask is attached", () => {
  const rows = [rawRow(), rawRow({ id: "act:b6f7e7e6-a29", phase: "running", work: "XTRM-1190" })]
  const overlaid = overlayRows(rows, {
    activations: [
      {
        activation_id: "act:9a61d0c4-341",
        specialist: "executor",
        state: "running",
        access: "write",
        issue_ref: "CORE-2834",
        issue_id: "iss_1",
        issue_revision: 1,
        attempt_id: "att_1",
        pi_session_id: "01a22704-31c1",
        worktree: "/home/dawid/dev/core/.xtrm/worktrees/core-sp-executor-core-2834",
        model: "zai/glm-4.6",
        thinking_level: "high",
        turn_count: 19,
        token_usage: { input_tokens: 1, output_tokens: 2, cache_creation_tokens: 3, cache_read_tokens: 4 },
        started_at: 1_000,
        last_activity_at: 5_000,
        purpose: null,
      },
      {
        activation_id: "act:b6f7e7e6-a29",
        specialist: "pr-reviewer",
        state: "needs_reply",
        access: "read",
        issue_ref: "XTRM-1190",
        issue_id: "iss_2",
        issue_revision: 2,
        attempt_id: "att_2",
        pi_session_id: null,
        worktree: "/tmp",
        model: "claude-opus-4",
        thinking_level: null,
        turn_count: 4,
        token_usage: null,
        started_at: 2_000,
        last_activity_at: 6_000,
        purpose: null,
      },
    ],
    asks: [{ message_id: "msg:612982c6-5b7", activation_id: "act:b6f7e7e6-a29", attempt_id: "att_2", kind: "question", asked_at: 6_000, body: "which base?" }],
  })
  assert.equal(overlaid.length, 2)
  assert.equal(overlaid[0]?.turns, 19)
  assert.deepEqual(overlaid[0]?.tokens, { input: 1, output: 2, cacheRead: 4, cacheWrite: 3 })
  assert.equal(overlaid[0]?.sessionId, "01a22704-31c1")
  assert.equal(overlaid[1]?.phase, "needs_reply")
  assert.equal(overlaid[1]?.askMessageId, "msg:612982c6-5b7")
  assert.equal(overlaid[1]?.askKind, "question")
  assert.equal(overlaid[1]?.askBody, "which base?")
  // An activation the host no longer holds is gone, not stale: the host disposes on stop.
  const dropped = overlayRows(rows, { activations: [], asks: [] })
  assert.deepEqual(dropped, [])
})

test("the visibility filter runs again after the overlay", () => {
  const rows = [rawRow({ phase: "settled" }), rawRow({ id: "act:2", phase: "stopped" }), rawRow({ id: "act:3", phase: "needs_reply" })]
  assert.deepEqual(
    finalizeHostStatus(rows).map((row) => row.id),
    ["act:3"],
  )
})

test("a host that cannot be reached leaves the transcript projection untouched", async () => {
  resetControlCache()
  const home = dir()
  const start = procStartOf(process.pid)
  writeFileSync(
    join(home, `${process.pid}.json`),
    JSON.stringify({ v: 1, pid: process.pid, proc_start: start, cwd: "/tmp", started_at: 1, package_version: "1", socket: join(home, "gone.sock") }),
    { mode: 0o600 },
  )
  const previous = process.env.SPECIALISTS_CONTROL_DIR
  process.env.SPECIALISTS_CONTROL_DIR = home
  try {
    const agent = {
      paneId: "%31",
      panePid: process.pid,
      piPid: process.pid,
      specialists: [rawRow()],
    } as unknown as ViewerAgent
    const session = { name: "xx", serverId: "1", capturedAt: 0, agents: [agent] } as unknown as ViewerSession
    await applyHostStatus([session])
    assert.equal(agent.specialists?.[0]?.phase, "running")
    assert.equal(agent.specialists?.length, 1)
    assert.equal(await statusForPid(process.pid, 100), null)
  } finally {
    if (previous === undefined) delete process.env.SPECIALISTS_CONTROL_DIR
    else process.env.SPECIALISTS_CONTROL_DIR = previous
    resetControlCache()
    rmSync(home, { recursive: true, force: true })
  }
})

test("an action reaches the host and a refused action keeps the host's code", async () => {
  resetControlCache()
  const home = dir()
  const socketPath = join(home, `${process.pid}.sock`)
  const server = await fakeHost(socketPath, (request) =>
    request.op === "stop" && request.activation_id === "act:ok"
      ? { ok: true, op: "stop", data: { cancelled_asks: [], abort_timed_out: false } }
      : { ok: false, op: request.op, error: { code: "invalid_state", message: "activation is not running" } },
  )
  const start = procStartOf(process.pid)
  writeFileSync(
    join(home, `${process.pid}.json`),
    JSON.stringify({ v: 1, pid: process.pid, proc_start: start, cwd: "/tmp", started_at: 1, package_version: "1", socket: socketPath }),
    { mode: 0o600 },
  )
  const previous = process.env.SPECIALISTS_CONTROL_DIR
  process.env.SPECIALISTS_CONTROL_DIR = home
  try {
    const ok = await actionForPid(process.pid, { action: "stop", activationId: "act:ok" })
    assert.equal(ok.ok, true)
    const refused = await actionForPid(process.pid, { action: "stop", activationId: "act:gone" })
    assert.equal(refused.ok, false)
    assert.equal(refused.error?.code, "invalid_state")
    const missing = await actionForPid(999_999, { action: "stop", activationId: "act:ok" })
    assert.equal(missing.error?.code, "not_found")
  } finally {
    server.close()
    if (previous === undefined) delete process.env.SPECIALISTS_CONTROL_DIR
    else process.env.SPECIALISTS_CONTROL_DIR = previous
    resetControlCache()
    rmSync(home, { recursive: true, force: true })
  }
})

test("a socket directory that does not exist is not an error", async () => {
  resetControlCache()
  const missing = join(tmpdir(), "spctl-absent", "nope")
  mkdirSync(missing, { recursive: true })
  try {
    assert.deepEqual(listControlHosts(missing), [])
    assert.equal(await statusForPid(process.pid), null)
  } finally {
    rmSync(join(tmpdir(), "spctl-absent"), { recursive: true, force: true })
  }
})

test("a host-counted row drops the windowed marker, a windowed one keeps it", () => {
  // `overlayRows` replaces the row's numbers with the host's own totals whenever the host reports
  // `token_usage`. A `partial` marker describes the tail window that produced the row, so keeping it
  // beside a total would tell the operator a lower bound is exact — or an exact number is a lower
  // bound. Without `token_usage` the token figure still comes from the window, so it stays
  // (XTRM-1225 review 6140806903, item 3).
  const rows = [rawRow({ partial: true }), rawRow({ id: "act:b6f7e7e6-a29", partial: true })]
  const overlaid = overlayRows(rows, {
    activations: [
      {
        activation_id: "act:9a61d0c4-341",
        specialist: "executor",
        state: "running",
        access: "write",
        issue_ref: "CORE-2834",
        issue_id: "iss_1",
        issue_revision: 1,
        attempt_id: "att_1",
        pi_session_id: "01a22704-31c1",
        worktree: "/tmp",
        model: "zai/glm-4.6",
        thinking_level: "high",
        turn_count: 19,
        token_usage: { input_tokens: 1, output_tokens: 2, cache_creation_tokens: 3, cache_read_tokens: 4 },
        started_at: 1_000,
        last_activity_at: 5_000,
        purpose: null,
      },
      {
        activation_id: "act:b6f7e7e6-a29",
        specialist: "pr-reviewer",
        state: "running",
        access: "read",
        issue_ref: "CORE-2834",
        issue_id: "iss_2",
        issue_revision: 2,
        attempt_id: "att_2",
        pi_session_id: "01a22704-31c2",
        worktree: "/tmp",
        model: "claude-opus-4",
        thinking_level: null,
        turn_count: 4,
        token_usage: null,
        started_at: 2_000,
        last_activity_at: 6_000,
        purpose: null,
      },
    ],
    asks: [],
  })
  assert.equal(overlaid[0]?.partial, false, "the host counted the whole activation")
  assert.equal(overlaid[1]?.partial, true, "the window still supplies the tokens")
})
