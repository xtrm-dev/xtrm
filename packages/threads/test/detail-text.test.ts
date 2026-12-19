import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"
import { fileURLToPath } from "node:url"

import { handleApi, resetDiscovery, seedDiscovery } from "../server/api.ts"
import { LOCAL_HOST_ID } from "../server/discover.ts"
import { cap } from "../server/session.ts"
import { DETAIL_TEXT_CAP, shownDetailText, type ThreadPayload, type ViewerAgent, type ViewerEvent } from "../src/shared/types.ts"

/**
 * XTRM-1359 F3: the XTRM-1327 split. The bulk `/api/thread` payload (lite()) must
 * not carry detailText; the per-event `/api/event` payload (detailOf) must carry
 * it, and EventBody must render it through shownDetailText without re-truncating
 * an already server-capped value (LOW double-truncation).
 */

const SCRATCH = mkdtempSync(join(tmpdir(), "threads-detail-text-"))
const HERE = fileURLToPath(new URL(".", import.meta.url))
after(() => {
  rmSync(SCRATCH, { recursive: true, force: true })
  resetDiscovery()
})

const T0 = Date.parse("2026-12-15T00:00:00.000Z")
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString()

function piFile(): string {
  const file = join(SCRATCH, "pi.jsonl")
  const lines = [
    { type: "session", version: 3, id: "s", timestamp: at(0), cwd: "/tmp" },
    { type: "message", id: "u1", parentId: null, timestamp: at(0), message: { role: "user", content: [{ type: "text", text: "run it" }], timestamp: T0 } },
    {
      type: "message",
      id: "a1",
      parentId: "u1",
      timestamp: at(1),
      message: { role: "assistant", content: [{ type: "toolCall", id: "call_1", name: "bash", arguments: { command: "ls" } }], timestamp: T0 + 1000 },
    },
    {
      type: "message",
      id: "r1",
      parentId: "a1",
      timestamp: at(2),
      message: {
        role: "toolResult",
        toolCallId: "call_1",
        toolName: "bash",
        content: [{ type: "text", text: "done" }],
        details: { exitCode: 0, marker: "detail-sentinel" },
        durationMs: 1234,
        timestamp: T0 + 2000,
      },
    },
  ]
  writeFileSync(file, lines.map((line) => JSON.stringify(line)).join("\n") + "\n")
  return file
}

function agent(file: string): ViewerAgent {
  return {
    id: "%1",
    paneId: "%1",
    panePid: 1,
    piPid: 2,
    provider: "pi",
    tmuxSession: "dt",
    windowIndex: 0,
    windowId: "@1",
    windowName: "dt",
    paneIndex: 0,
    name: "dt",
    role: null,
    title: "dt",
    cwd: "/tmp",
    repo: undefined,
    sessionFile: file,
    sessionId: "s",
    sessionName: "dt",
    model: null,
    thinkingLevel: null,
    modifiedAt: Date.now(),
    lastWriteAt: T0,
    eventCount: 4,
    status: "idle",
    statusNote: null,
    context: undefined,
  } as ViewerAgent
}

test("shownDetailText leaves a server-capped value intact and slices only uncapped overflow", () => {
  assert.equal(shownDetailText("short"), "short")
  const serverCapped = cap("z".repeat(20_000), DETAIL_TEXT_CAP).text
  assert.ok(serverCapped.length > DETAIL_TEXT_CAP, "server cap adds the marker past the slice")
  assert.equal(shownDetailText(serverCapped), serverCapped, "no second truncation, marker preserved")
  const plain = shownDetailText("y".repeat(20_000))
  assert.match(plain, /^y{6000}\n… truncated \(14000 more characters\)$/)
})

test("EventBody renders detailText through shownDetailText", () => {
  const source = readFileSync(join(HERE, "..", "src", "components", "EventDetail.tsx"), "utf8")
  assert.match(source, /shownDetailText\(text\)/, "DetailText uses the shared display cap")
  assert.match(source, /event\.detailText \? <DetailText text=\{event\.detailText\} \/>/, "EventBody renders detailText when present")
})

test("detailText is absent from /api/thread lite() and present from /api/event detailOf", async () => {
  const file = piFile()
  seedDiscovery({
    sessions: [
      {
        name: "dt",
        tmuxServer: "/fixture/default.sock",
        defaultSocket: true,
        serverId: "s",
        agents: [agent(file)],
        capturedAt: Date.now(),
      },
    ],
  })
  const server = createServer((req, res) => {
    void handleApi(req, res).then((handled) => {
      if (!handled) res.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = (server.address() as AddressInfo).port
  try {
    const threadRes = await fetch(`http://127.0.0.1:${port}/api/thread?session=dt&scope=branch`)
    assert.equal(threadRes.status, 200)
    const thread = (await threadRes.json()) as ThreadPayload
    const liteResult = thread.events.find((event) => event.kind === "tool-result")
    assert.ok(liteResult, "the tool-result row is in the thread payload")
    assert.equal(liteResult?.detailText, undefined, "lite() drops detailText from the bulk payload")

    const seq = liteResult!.seq
    const detailRes = await fetch(
      `http://127.0.0.1:${port}/api/event?session=dt&paneId=${encodeURIComponent("%1")}&seq=${seq}&h=${encodeURIComponent(LOCAL_HOST_ID)}&generation=s`,
    )
    assert.equal(detailRes.status, 200)
    const detail = (await detailRes.json()) as ViewerEvent
    assert.match(detail.detailText ?? "", /detail-sentinel/, "detailOf returns the full detailText on expand")
    assert.match(detail.detailText ?? "", /duration: 1\.2s/)
  } finally {
    server.close()
    resetDiscovery()
  }
})
