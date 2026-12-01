import assert from "node:assert/strict"
import { appendFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"

import { handleApi, resetDiscovery, seedDiscovery } from "../server/api.ts"
import { parseClaudeFile } from "../server/claude.ts"
import { cachedFiles, normalizeEvent, parseSessionFile, pruneFileCaches } from "../server/session.ts"
import { previousRange, retain, retainedKeys, forget, transcriptStats } from "../server/transcripts.ts"
import type { ThreadPayload, ViewerAgent } from "../src/shared/types.ts"

const dir = mkdtempSync(join(tmpdir(), "threads-retention-"))
after(() => rmSync(dir, { recursive: true, force: true }))

function record(id: string, parentId: string | null, at: number, text = `message ${id} with é😀`) {
  return JSON.stringify({ type: "message", id, parentId, timestamp: at, message: { role: "user", timestamp: at, content: [{ type: "text", text }] } }) + "\n"
}

function withBytes(t: { after: (fn: () => void) => void }, width: number, budget?: number) {
  for (const [key, value] of Object.entries({ THREADS_TAIL_BYTES: width, THREADS_CACHE_BYTES: budget })) {
    const old = process.env[key]
    t.after(() => {
      if (old === undefined) delete process.env[key]
      else process.env[key] = old
    })
    if (value !== undefined) process.env[key] = String(value)
  }
}

test("tail and earlier windows split only at complete records and retain UTF-8", (t) => {
  const lines = Array.from({ length: 10 }, (_, i) => record(`u${i}`, i ? `u${i - 1}` : null, i))
  const file = join(dir, "utf8.jsonl")
  const width = Buffer.byteLength(lines.slice(-2).join("")) + 11
  withBytes(t, width)
  writeFileSync(file, lines.join(""))
  let parsed = parseSessionFile(file)
  assert.deepEqual(parsed.events.map((e) => e.id), ["u8", "u9"])
  assert.equal(parsed.range?.start, Buffer.byteLength(lines.slice(0, 8).join("")))
  const ids = parsed.events.map((e) => e.id)
  while (parsed.previousEnd) {
    const end = parsed.previousEnd
    parsed = parseSessionFile(file, previousRange(end))
    assert.ok(parsed.previousEnd! < end)
    ids.unshift(...parsed.events.map((e) => e.id))
  }
  assert.deepEqual(ids, lines.map((row) => JSON.parse(row).id))
  assert.match(JSON.stringify(parsed.events), /é😀/)
})

test("append retries a partial UTF-8 record; rotation does not reuse either window", (t) => {
  const file = join(dir, "append.jsonl")
  const lines = [record("a", null, 0), record("b", "a", 1)]
  const partial = Buffer.from(record("c", "b", 2))
  const cut = partial.indexOf(Buffer.from("😀")) + 1
  withBytes(t, Buffer.byteLength(lines.join("")) + cut + 10)
  writeFileSync(file, Buffer.concat([Buffer.from(lines.join("")), partial.subarray(0, cut)]))
  const first = parseSessionFile(file)
  assert.deepEqual(first.events.map((e) => e.id), ["a", "b"])
  appendFileSync(file, partial.subarray(cut))
  const latest = parseSessionFile(file)
  assert.equal(latest.events.at(-1)?.id, "c")
  assert.match(JSON.stringify(latest.events.at(-1)), /é😀/)

  const end = latest.previousEnd!
  const historic = parseSessionFile(file, previousRange(end))
  renameSync(file, `${file}.old`)
  writeFileSync(file, (lines.join("") + partial.toString()).replaceAll('"a"', '"x"'))
  const rotated = parseSessionFile(file)
  assert.notEqual(rotated.identity, first.identity)
  assert.notEqual(parseSessionFile(file, previousRange(end)).identity, historic.identity)
})

test("file windows share one LRU budget and an evicted window is re-readable", (t) => {
  const row = record("a", null, 0)
  const cost = 512 + 2 * Buffer.byteLength(row) + 800
  withBytes(t, 2048, 2 * cost)
  const [a, b, c] = ["lru-a", "lru-b", "lru-c"].map((name) => join(dir, name))
  for (const path of [a, b, c]) writeFileSync(path, row)
  const first = parseSessionFile(a)
  parseSessionFile(b)
  parseSessionFile(a)
  parseSessionFile(c)
  assert.deepEqual(cachedFiles().sort(), [a, c].sort())
  assert.ok(transcriptStats().bytes <= 2 * cost)
  assert.deepEqual(parseSessionFile(b).events, first.events)
  assert.deepEqual(cachedFiles().sort(), [b, c].sort())
})

test("an absent Claude pane loses its tail and history after two discoveries", (t) => {
  const file = join(dir, "claude.jsonl")
  const rows = Array.from({ length: 10 }, (_, i) => JSON.stringify({
    type: "user", uuid: String(i), timestamp: new Date(i).toISOString(), message: { role: "user", content: `prompt ${i}` },
  }) + "\n").join("")
  withBytes(t, 512)
  writeFileSync(file, rows)
  const tail = parseClaudeFile(file)
  assert.ok(tail.previousEnd)
  parseClaudeFile(file, previousRange(tail.previousEnd))
  assert.equal(transcriptStats().files[file].chunks, 2)
  pruneFileCaches(new Set())
  assert.equal(transcriptStats().files[file].chunks, 2)
  pruneFileCaches(new Set())
  assert.equal(transcriptStats().files[file], undefined)
})

function agent(id: string, file: string): ViewerAgent {
  return {
    id, paneId: id, panePid: 1, piPid: 2, provider: "pi", tmuxSession: "retention", windowIndex: 1,
    windowId: "@1", windowName: "retention", paneIndex: 0, name: id, title: id, cwd: "/tmp", role: null,
    sessionFile: file, sessionId: id, sessionName: id, model: null, thinkingLevel: null, modifiedAt: 1,
    lastWriteAt: 1, eventCount: 6, status: "idle", statusNote: null,
  }
}

test("HTTP history follows the tail's Pi branch, retains readable detail, and exposes the budget", async (t) => {
  const rows = [record("a", null, 1), record("b", "a", 2), record("unrelated", "a", 3), record("c", "b", 4), record("d", "c", 5), record("e", "d", 6)]
  const file = join(dir, "history.jsonl")
  const other = join(dir, "other.jsonl")
  writeFileSync(file, rows.join(""))
  writeFileSync(other, rows.join(""))
  withBytes(t, Buffer.byteLength(rows.slice(-2).join("")) + 8, 48_000)
  const session = { name: "retention", serverId: "test", capturedAt: 0, agents: [agent("%1", file), agent("%2", other)] }
  seedDiscovery({ sessions: [session] })
  const server = createServer((req, res) => void handleApi(req, res))
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => {
    resetDiscovery()
    return new Promise<void>((resolve) => server.close(() => resolve()))
  })
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  async function get<T>(path: string): Promise<T> {
    const res = await fetch(origin + path)
    assert.equal(res.status, 200)
    return res.json() as Promise<T>
  }
  const route = "/api/thread?session=retention&p=%251&scope=branch"
  const first = await get<ThreadPayload>(route)
  for (const key of retainedKeys("frame:")) forget(key)
  assert.deepEqual(await get<ThreadPayload>(route), first, "a regenerated frame keeps its snapshot timestamp")
  assert.ok(first.earlier?.toString().startsWith("h."))
  assert.ok(first.events.every((e) => e.agentId === "%1"))
  assert.deepEqual(first.events.map((e) => e.summary), ["message d with é😀", "message e with é😀"])
  const all = await get<{ reset: boolean }>(route.replace("scope=branch", "scope=all") + `&before=${first.earlier}`)
  assert.equal(all.reset, true)
  let page = first
  const history: ThreadPayload["events"] = []
  while (page.hasEarlier && page.earlier !== null) {
    const cursor = page.earlier
    page = await get<ThreadPayload>(`${route}&before=${cursor}&revision=${first.revision}`)
    assert.notEqual(page.earlier, cursor)
    history.unshift(...page.events)
  }
  assert.deepEqual(history.map((e) => e.summary), ["message a with é😀", "message b with é😀", "message c with é😀"])
  assert.ok(history.every((e) => e.agentId === "%1" && e.chunkEnd))
  // Push the ledger past its budget and prove a historic chunk really goes, before re-reading it.
  await get(route)
  assert.ok((transcriptStats().files[file]?.chunks ?? 0) >= 1, "the history chunk is cached")
  retain("test-pressure", {}, transcriptStats().budget - 1)
  assert.deepEqual(retainedKeys("chunk:"), [], "the pressure evicted every transcript chunk")
  assert.equal(transcriptStats().files[file], undefined, "no chunk of this file survives the pressure")
  forget("test-pressure")
  const row = history[0]
  const detail = await get<ThreadPayload["events"][number]>(`/api/event?session=retention&paneId=%251&seq=${row.seq}&chunkEnd=${row.chunkEnd}`)
  assert.equal(detail.id, row.id)
  assert.match(detail.raw ?? "", /message a with é😀/)
  const health = await get<{ ok: boolean; rss: number; cache: ReturnType<typeof transcriptStats>; stages: Record<string, { count: number; p50: number; p95: number }> }>("/api/health")
  assert.ok(health.ok && health.rss > 0)
  assert.ok(health.cache.bytes <= health.cache.budget)
  assert.ok(health.cache.files[file].chunks >= 1)
  assert.deepEqual(Object.keys(health.stages), ["discovery", "transcriptDelta", "specialistsJoin", "serialise"])
  for (const stage of [health.stages.transcriptDelta, health.stages.serialise]) {
    assert.ok(stage.count > 0 && stage.p95 >= stage.p50)
  }
})

async function serve(t: { after: (fn: () => unknown) => void }, session: { name: string; serverId: string; capturedAt: number; agents: ViewerAgent[] }) {
  seedDiscovery({ sessions: [session] })
  const server = createServer((req, res) => void handleApi(req, res))
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => {
    resetDiscovery()
    return new Promise<void>((resolve) => server.close(() => resolve()))
  })
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return async function get<T>(path: string): Promise<T> {
    const res = await fetch(origin + path)
    const body = await res.text()
    assert.equal(res.status, 200, `${path} -> ${res.status} ${body.slice(0, 200)}`)
    return JSON.parse(body) as T
  }
}

test("a tool call in the older chunk pairs with its result in the tail after backfill", async (t) => {
  const preamble = record("intro", null, 0)
  const call = JSON.stringify({
    type: "message", id: "call-1", parentId: "intro", timestamp: 1,
    message: { role: "assistant", timestamp: 1, content: [{ type: "toolCall", id: "call_1", name: "bash", arguments: { command: "ls" } }] },
  }) + "\n"
  const result = JSON.stringify({
    type: "message", id: "res-1", parentId: "call-1", timestamp: 2,
    message: { role: "toolResult", toolCallId: "call_1", toolName: "bash", timestamp: 2, content: [{ type: "text", text: "file.txt" }] },
  }) + "\n"
  const file = join(dir, "seam.jsonl")
  // The cut falls between the call and its result: the tail holds only the result row.
  withBytes(t, Buffer.byteLength(result) + 4)
  writeFileSync(file, preamble + call + result)
  const get = await serve(t, { name: "seam", serverId: "test", capturedAt: 0, agents: [agent("%1", file)] })
  const route = "/api/thread?session=seam&p=%251&scope=branch"
  const tail = await get<ThreadPayload>(route)
  assert.deepEqual(tail.events.map((event) => event.kind), ["tool-result"])
  assert.equal(tail.events[0].toolCallId, "call_1")
  assert.ok(tail.earlier, "the tail has an older window to fetch")
  const older = await get<ThreadPayload>(`${route}&before=${tail.earlier}&revision=${tail.revision}`)
  assert.deepEqual(older.events.map((event) => event.kind), ["assistant"], "the call sits on the older side of the cut")
  const call1 = older.events.find((event) => event.kind === "assistant")
  assert.equal(call1?.parts?.find((part) => part.type === "tool-call")?.toolCallId, "call_1")
  const merged = [...older.events, ...tail.events]
  assert.equal(new Set(merged.map((event) => event.id)).size, merged.length, "no row repeats across the seam")
  const calls = merged.flatMap((event) => event.parts ?? []).filter((part) => part.type === "tool-call")
  const results = merged.filter((event) => event.kind === "tool-result")
  assert.equal(calls.length, 1)
  assert.equal(results.length, 1)
  assert.equal(calls[0].toolCallId, results[0].toolCallId, "the call and its result still pair after backfill")
})

test("the same history cursor twice returns the same rows, not duplicates", async (t) => {
  const rows = [record("a", null, 1), record("b", "a", 2), record("c", "b", 3), record("d", "c", 4)]
  const file = join(dir, "idempotent.jsonl")
  withBytes(t, Buffer.byteLength(rows.slice(-1).join("")) + 4)
  writeFileSync(file, rows.join(""))
  const get = await serve(t, { name: "idempotent", serverId: "test", capturedAt: 0, agents: [agent("%1", file)] })
  const route = "/api/thread?session=idempotent&p=%251&scope=branch"
  const first = await get<ThreadPayload>(route)
  assert.deepEqual(first.events.map((event) => event.summary), ["message d with é😀"])
  const older = `${route}&before=${first.earlier}&revision=${first.revision}`
  const once = await get<ThreadPayload>(older)
  const twice = await get<ThreadPayload>(older)
  assert.deepEqual(twice.events.map((event) => event.summary), once.events.map((event) => event.summary))
  const ids = once.events.map((event) => event.id)
  assert.equal(new Set(ids).size, ids.length, "one page holds one row per id")
  assert.equal(twice.earlier, once.earlier, "the cursor does not move on a repeat request")
  const merged = new Map<string, string>()
  for (const event of [...once.events, ...twice.events]) merged.set(event.id, event.summary)
  assert.equal(merged.size, once.events.length, "merging by id yields no duplicated rows")
})

test("a Pi record that cannot yield its source line marks the detail missing instead of faking it", (t) => {
  const entry: Record<string, unknown> = { type: "message", id: "loop", message: { role: "user", timestamp: 1, content: [] } }
  entry.self = entry
  const warnings: string[] = []
  const warn = console.warn
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")) }
  t.after(() => { console.warn = warn })
  const event = normalizeEvent(entry, { id: "%9", name: "loop" }, 3, true)
  assert.equal(event.raw, undefined, "no fabricated raw line")
  assert.equal(event.rawMissing, true, "the operator is told the detail is missing")
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /%9#3/, "the warning names the agent and the row, not a session path")
  assert.doesNotMatch(warnings[0], /\//, "no transcript path is logged")
  const poll = normalizeEvent(entry, { id: "%9", name: "loop" }, 3, true, { raw: false })
  assert.equal(poll.rawMissing, undefined, "the poll path carries no detail flags")
  assert.equal(poll.raw, undefined)
})
