/**
 * Route-level tests for `POST /api/activation/action` (XTRM-1062 §9.1; seconder finding on #539).
 *
 * The module tests in `specialist-control.test.ts` prove the socket behaviour; these drive
 * `handleApi` itself because the defects that survived review lived at the HTTP boundary: a host
 * refusal lost its code token, and an unanswered mutation read as a failure. A dispatcher
 * transcript is the only fixture here — no real activation, no tmux, no preview server.
 */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import test from "node:test"

import { handleApi, overrideActionTimeout, overrideWriteDiscovery, resetDiscovery, seedDiscovery } from "../server/api.ts"
import { procStartOf, resetControlCache } from "../server/specialists-control.ts"
import { refreshSpecialists, resetSpecialists } from "../server/specialists.ts"
import type { ViewerAgent, ViewerSession } from "../src/shared/types.ts"

const PANE = "%12"
const ACTIVATION = "act:9a61d0c4-341"

/** One dispatch edge, in the shape a Pi dispatcher transcript writes it. */
const DISPATCH = [
  {
    type: "message",
    timestamp: "2026-11-29T11:00:20.000Z",
    message: {
      role: "assistant",
      content: [{ type: "toolCall", id: "call_1", name: "specialist_dispatch", arguments: { specialist: "executor", issue_ref: "CORE-2834" } }],
    },
  },
  {
    type: "message",
    timestamp: "2026-11-29T11:00:21.000Z",
    message: {
      role: "toolResult",
      toolCallId: "call_1",
      content: [
        {
          type: "text",
          text: JSON.stringify({ status: "dispatched", activation_id: ACTIVATION, specialist: "executor", issue_ref: "CORE-2834", state: "running" }),
        },
      ],
    },
  },
]

const home = mkdtempSync(join(tmpdir(), "pi-viewer-action-"))
const transcript = join(home, "dispatcher.jsonl")
// A transcript line is complete only with its newline; the tail is held as a partial line.
writeFileSync(transcript, DISPATCH.map((entry) => JSON.stringify(entry)).join("\n") + "\n")

const AGENT = {
  id: PANE,
  paneId: PANE,
  panePid: 1200,
  piPid: process.pid,
  provider: "pi",
  tmuxSession: "probe",
  windowIndex: 0,
  windowId: "@0",
  windowName: "w0",
  paneIndex: 12,
  name: "agent-probe",
  role: "worker",
  title: "",
  cwd: "/home/u/agent-probe",
  sessionFile: transcript,
  sessionId: null,
  sessionName: null,
  model: null,
  thinkingLevel: null,
  modifiedAt: 0,
  lastWriteAt: 0,
  eventCount: 0,
  status: "working",
  statusNote: null,
} as unknown as ViewerAgent

const SESSION = { name: "probe", serverId: "1:probe", agents: [AGENT] } as unknown as ViewerSession

interface Answer {
  status: number
  body: Record<string, unknown>
}

/** One request through handleApi, with a minimal Node stream standing in for the socket. */
async function call(body: unknown): Promise<Answer> {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]) as unknown as IncomingMessage
  req.method = "POST"
  req.url = "/api/activation/action"
  req.headers = {
    host: "127.0.0.1:5199",
    "content-type": "application/json",
    origin: "http://127.0.0.1:5199",
    "sec-fetch-site": "same-origin",
  }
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
  return { status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} }
}

/** Advertise a host for `pid`, with the caller's socket path. */
function advertise(pid: number, socket: string): void {
  writeFileSync(
    join(process.env.SPECIALISTS_CONTROL_DIR as string, `${pid}.json`),
    JSON.stringify({ v: 1, pid, proc_start: procStartOf(pid), cwd: "/tmp", started_at: 1, package_version: "1", socket }),
    { mode: 0o600 },
  )
}

const previousControlDir = process.env.SPECIALISTS_CONTROL_DIR
const previousPath = process.env.PATH
const bin = join(home, "bin")
process.env.PATH = `${bin}:${previousPath ?? ""}`

test.beforeEach(() => {
  resetDiscovery()
  resetSpecialists()
  resetControlCache()
  overrideActionTimeout(null)
  // No host tick filter: the fixture's timestamps are fixed, not this process's start.
  refreshSpecialists([AGENT], { hostStart: () => null })
  seedDiscovery({ sessions: [SESSION] })
  overrideWriteDiscovery(async () => ({ sessions: [SESSION] }))
  process.env.SPECIALISTS_CONTROL_DIR = join(home, "control")
  rmSync(join(home, "control"), { recursive: true, force: true })
  mkdirSync(join(home, "control"), { recursive: true })
})

test.after(() => {
  resetDiscovery()
  resetSpecialists()
  resetControlCache()
  overrideActionTimeout(null)
  overrideWriteDiscovery(null)
  process.env.SPECIALISTS_CONTROL_DIR = previousControlDir
  process.env.PATH = previousPath
  rmSync(home, { recursive: true, force: true })
})

test("an activation the pane does not hold answers 404", async () => {
  const answer = await call({ paneId: PANE, activationId: "act:ffffffff-999", action: "stop" })
  assert.equal(answer.status, 404)
  assert.deepEqual(answer.body.code, "not_found")
})

test("a pane with no live host answers 409 and names the missing channel", async () => {
  const answer = await call({ paneId: PANE, activationId: ACTIVATION, action: "stop", reason: "test" })
  assert.equal(answer.status, 409)
  assert.equal(answer.body.code, "invalid_state")
  assert.match(String(answer.body.error), /no live activation host/)
})

test("a host that cannot be reached answers 502 with its code", async () => {
  // The record advertises a path that exists but is not a socket: connect fails before a byte is written.
  const dead = join(home, "control", "dead.sock")
  writeFileSync(dead, "")
  advertise(process.pid, dead)
  const answer = await call({ paneId: PANE, activationId: ACTIVATION, action: "stop", reason: "test" })
  assert.equal(answer.status, 502)
  assert.equal(answer.body.code, "internal")
})

test("a host refusal keeps its own code token beside the message", async () => {
  const socket = join(home, "control", "refuse.sock")
  const server = createServer((connection) => {
    connection.once("data", () => {
      connection.end(JSON.stringify({ ok: false, error: { code: "invalid_state", message: "activation is settled; nothing to stop" } }) + "\n")
    })
  })
  await new Promise<void>((resolve) => server.listen(socket, resolve))
  advertise(process.pid, socket)
  try {
    const answer = await call({ paneId: PANE, activationId: ACTIVATION, action: "stop", reason: "test" })
    assert.equal(answer.status, 409)
    assert.equal(answer.body.code, "invalid_state")
    assert.match(String(answer.body.error), /nothing to stop/)
  } finally {
    server.close()
  }
})

test("a host that receives the mutation but never answers reports an unknown outcome, not a failure", async () => {
  const socket = join(home, "control", "mute.sock")
  const mute = createServer(() => {
    // accept the connection and never answer
  })
  await new Promise<void>((resolve) => mute.listen(socket, resolve))
  advertise(process.pid, socket)
  overrideActionTimeout(60)
  try {
    const answer = await call({ paneId: PANE, activationId: ACTIVATION, action: "stop", reason: "test" })
    assert.equal(answer.status, 202)
    assert.equal(answer.body.ok, false)
    assert.equal(answer.body.outcome, "unknown")
    assert.equal(answer.body.action, "stop")
    assert.equal(answer.body.activationId, ACTIVATION)
  } finally {
    mute.close()
  }
})

test("a host that accepts and closes without a body reports the same unknown outcome", async () => {
  const socket = join(home, "control", "half.sock")
  const half = createServer((connection) => {
    connection.once("data", () => connection.end())
  })
  await new Promise<void>((resolve) => half.listen(socket, resolve))
  advertise(process.pid, socket)
  try {
    const answer = await call({ paneId: PANE, activationId: ACTIVATION, action: "stop", reason: "test" })
    assert.equal(answer.status, 202)
    assert.equal(answer.body.outcome, "unknown")
  } finally {
    half.close()
  }
})

test("an unreadable host reply takes the same unknown-outcome path as an empty body", async () => {
  // The view branches on outcome === "unknown" (ActivationView.run), so a 202 without that token
  // would send the bar down its failure path and skip the re-read.
  for (const reply of ["null", "not json"]) {
    const socket = join(home, "control", "unreadable.sock")
    const garbled = createServer((connection) => {
      connection.once("data", () => connection.end(reply))
    })
    await new Promise<void>((resolve) => garbled.listen(socket, resolve))
    advertise(process.pid, socket)
    try {
      const answer = await call({ paneId: PANE, activationId: ACTIVATION, action: "stop", reason: "test" })
      assert.equal(answer.status, 202, reply)
      assert.equal(answer.body.ok, false, reply)
      assert.equal(answer.body.outcome, "unknown", reply)
    } finally {
      garbled.close()
    }
  }
})

test("each host refusal maps to its HTTP status and keeps its token", async () => {
  const table = [
    { code: "not_found", status: 404 },
    { code: "invalid_state", status: 409 },
    { code: "unsupported_version", status: 400 },
    { code: "internal", status: 502 },
    { code: "bad_request", status: 400 },
  ]
  for (const row of table) {
    const socket = join(home, "control", `${row.code}.sock`)
    const server = createServer((connection) => {
      connection.once("data", () => connection.end(JSON.stringify({ ok: false, error: { code: row.code, message: `refused: ${row.code}` } }) + "\n"))
    })
    await new Promise<void>((resolve) => server.listen(socket, resolve))
    advertise(process.pid, socket)
    try {
      const answer = await call({ paneId: PANE, activationId: ACTIVATION, action: "stop", reason: "test" })
      assert.equal(answer.status, row.status, row.code)
      assert.equal(answer.body.code, row.code)
    } finally {
      server.close()
    }
  }
})

test("a body that names no known action answers 400 with bad_request", async () => {
  const answer = await call({ paneId: PANE, activationId: ACTIVATION, action: "restart" })
  assert.equal(answer.status, 400)
  assert.equal(answer.body.code, "bad_request")
})
