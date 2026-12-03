import assert from "node:assert/strict"
import { appendFileSync, closeSync, mkdtempSync, openSync, readSync, renameSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"

import { carryCapturedAt, currentSnapshot, handleApi, resetDiscovery, seedDiscovery } from "../server/api.ts"
import { normalizeClaudeEvent, parseClaudeFile } from "../server/claude.ts"
import { cachedFiles, normalizeEvent, parseSessionFile, pruneFileCaches, readSessionHeader } from "../server/session.ts"
import { budget, COUNTED_LIMIT, MAX_SKIP_RECORDS, NO_BYTE, skipIsFloor, UNREADABLE, readableBoundary, setByteProbe, skipStatsFor, walkBoundary, windowBytes } from "../server/transcripts.ts"
import { previousRange, readRecords, retain, retainedKeys, dropTranscript, forget, transcriptStats } from "../server/transcripts.ts"
import type { ThreadPayload, ViewerAgent } from "../src/shared/types.ts"

const dir = mkdtempSync(join(tmpdir(), "threads-retention-"))
after(() => rmSync(dir, { recursive: true, force: true }))

/** The server's floor for `THREADS_TAIL_BYTES` (server/transcripts.ts `MIN_WINDOW`). */
const FLOOR = 4 * 1024

function record(id: string, parentId: string | null, at: number, text = `message ${id} with é😀`) {
  return JSON.stringify({ type: "message", id, parentId, timestamp: at, message: { role: "user", timestamp: at, content: [{ type: "text", text }] } }) + "\n"
}

/**
 * A record padded to roughly `bytes` of source. The floor is 4 KiB, so a test that needs a window
 * boundary in a particular place has to build a file that is larger than that floor.
 */
function big(id: string, parentId: string | null, at: number, bytes = 1_400) {
  return record(id, parentId, at, `message ${id} with é😀 ${"p".repeat(Math.max(0, bytes - 100))}`)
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

function offsets(lines: string[]): number[] {
  const starts: number[] = []
  let at = 0
  for (const line of lines) {
    starts.push(at)
    at += Buffer.byteLength(line)
  }
  return starts
}

test("tail and earlier windows split only at complete records and retain UTF-8", (t) => {
  const lines = Array.from({ length: 24 }, (_, i) => big(`u${i}`, i ? `u${i - 1}` : null, i))
  const file = join(dir, "utf8.jsonl")
  withBytes(t, FLOOR)
  writeFileSync(file, lines.join(""))
  let parsed = parseSessionFile(file)
  assert.ok(parsed.events.length > 0, "the tail window holds records")
  assert.ok(parsed.events.length < lines.length, "the tail window is a window, not the whole file")
  assert.ok(offsets(lines).includes(parsed.range!.start), "the window starts on a record boundary")
  assert.match(JSON.stringify(parsed.events), /é😀/, "a multi-byte character survives the cut")
  const ids = parsed.events.map((event) => event.id)
  while (parsed.previousEnd) {
    const end = parsed.previousEnd
    parsed = parseSessionFile(file, previousRange(end))
    assert.ok(parsed.previousEnd! < end, "each history read moves strictly backwards")
    ids.unshift(...parsed.events.map((event) => event.id))
  }
  assert.deepEqual(ids, lines.map((row) => JSON.parse(row).id), "the windows together hold every record once, in order")
})

test("append retries a partial UTF-8 record; rotation does not reuse either window", (t) => {
  const file = join(dir, "append.jsonl")
  const padding = Array.from({ length: 8 }, (_, i) => big(`p${i}`, i ? `p${i - 1}` : null, i, 500))
  const lines = [record("a", "p7", 8), record("b", "a", 9)]
  const partial = Buffer.from(record("c", "b", 10))
  const cut = partial.indexOf(Buffer.from("😀")) + 1
  withBytes(t, FLOOR)
  writeFileSync(file, Buffer.concat([Buffer.from(padding.join("") + lines.join("")), partial.subarray(0, cut)]))
  const first = parseSessionFile(file)
  assert.deepEqual(first.events.slice(-2).map((event) => event.id), ["a", "b"])
  assert.ok(!first.events.some((event) => event.id === "c"), "a half-written record is not read")
  appendFileSync(file, partial.subarray(cut))
  const latest = parseSessionFile(file)
  assert.equal(latest.events.at(-1)?.id, "c", "the appended record is read once it is complete")
  assert.match(JSON.stringify(latest.events.at(-1)), /é😀/)

  const end = latest.previousEnd!
  const historic = parseSessionFile(file, previousRange(end))
  renameSync(file, `${file}.old`)
  writeFileSync(file, (padding.join("") + lines.join("") + partial.toString()).replaceAll('"a"', '"x"'))
  const rotated = parseSessionFile(file)
  assert.notEqual(rotated.identity, first.identity)
  assert.notEqual(parseSessionFile(file, previousRange(end)).identity, historic.identity)
})

test("file windows share one LRU budget and an evicted window is re-readable", (t) => {
  const row = big("a", null, 0, 1_400)
  withBytes(t, FLOOR)
  const [a, b, c] = ["lru-a", "lru-b", "lru-c"].map((name) => join(dir, name))
  for (const path of [a, b, c]) writeFileSync(path, row)
  // Start from an empty ledger: every test shares one process, and a leftover window would make the
  // measured cost the whole ledger instead of one window.
  for (const key of retainedKeys("")) forget(key)
  const first = parseSessionFile(a)
  const cost = transcriptStats().bytes
  assert.ok(cost > 0)
  const old = process.env.THREADS_CACHE_BYTES
  process.env.THREADS_CACHE_BYTES = String(2 * cost)
  t.after(() => {
    if (old === undefined) delete process.env.THREADS_CACHE_BYTES
    else process.env.THREADS_CACHE_BYTES = old
  })
  parseSessionFile(b)
  parseSessionFile(a)
  parseSessionFile(c)
  assert.deepEqual(cachedFiles().sort(), [a, c].sort(), "the oldest window leaves when the budget is reached")
  assert.ok(transcriptStats().bytes <= 2 * cost)
  assert.deepEqual(parseSessionFile(b).events, first.events, "an evicted window is re-readable from the file")
  assert.deepEqual(cachedFiles().sort(), [b, c].sort())
})

test("an absent Claude pane loses its tail and history after two discoveries", (t) => {
  const file = join(dir, "claude.jsonl")
  const rows = Array.from({ length: 10 }, (_, i) => JSON.stringify({
    type: "user", uuid: String(i), timestamp: new Date(i).toISOString(),
    message: { role: "user", content: `prompt ${i} ${"p".repeat(900)}` },
  }) + "\n").join("")
  withBytes(t, FLOOR)
  writeFileSync(file, rows)
  const tail = parseClaudeFile(file)
  assert.ok(tail.previousEnd)
  parseClaudeFile(file, previousRange(tail.previousEnd))
  assert.equal(transcriptStats().files[file].chunks, 2)
  pruneFileCaches(new Set())
  assert.equal(transcriptStats().files[file].chunks, 2, "one absence is not enough to evict a live pane's windows")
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

test("the thread API resets a cursor from another host, socket or tmux generation", async (t) => {
  const file = join(dir, "identity.jsonl")
  writeFileSync(file, record("identity", null, 1))
  const initial = {
    name: "identity", host: "laptop", serverId: "/tmux/default", generation: "41:/tmux/default", capturedAt: 1, agents: [agent("%1", file)],
  }
  const server = createServer((req, res) => void handleApi(req, res))
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => {
    resetDiscovery()
    return new Promise<void>((resolve) => server.close(() => resolve()))
  })
  const route = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/thread?session=identity&p=%251`
  async function get(query = ""): Promise<ThreadPayload> {
    const res = await fetch(route + query)
    assert.equal(res.status, 200)
    return res.json()
  }

  seedDiscovery({ sessions: [initial] })
  const first = await get()
  assert.equal(first.events.length, 1)
  const cursor = `&since=${first.cursor}&revision=${encodeURIComponent(first.revision)}`
  assert.equal((await get(cursor)).unchanged, true)

  // A tmux restart keeps the socket, so it keeps the identity: links, history and read state stay
  // with the instance. The projection is content, so it is keyed by the generation too and a
  // reused pane id cannot inherit the previous pane's thread — the client re-renders instead.
  seedDiscovery({ sessions: [{ ...initial, generation: "42:/tmux/default" }] })
  const restarted = await get(cursor)
  assert.equal(restarted.unchanged, undefined)
  assert.equal(restarted.reset, true)
  assert.equal(restarted.events.length, 1)
  assert.notEqual(restarted.revision, first.revision)

  for (const other of [
    { ...initial, host: "desktop" },
    { ...initial, serverId: "/tmux/secondary" },
  ]) {
    seedDiscovery({ sessions: [other] })
    const response = await get(cursor)
    assert.equal(response.reset, true)
    assert.equal(response.events.length, 1)
    assert.notEqual(response.revision, first.revision)
    assert.notEqual(response.version, first.version)
  }

  seedDiscovery({ sessions: [initial] })
  assert.equal((await get(cursor)).unchanged, true, "the original cursor space survives the other sessions")
})

test("HTTP history follows the tail's Pi branch, retains readable detail, and exposes the budget", async (t) => {
  const rows = [
    big("a", null, 1), big("b", "a", 2), big("unrelated", "a", 3, 1_000),
    big("c", "b", 4), big("d", "c", 5), big("e", "d", 6),
  ]
  const file = join(dir, "history.jsonl")
  const other = join(dir, "other.jsonl")
  writeFileSync(file, rows.join(""))
  writeFileSync(other, rows.join(""))
  withBytes(t, FLOOR, 400_000)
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
  const name = (event: ThreadPayload["events"][number]) => event.summary.split(" ")[1]
  const route = "/api/thread?session=retention&p=%251&scope=branch"
  const first = await get<ThreadPayload>(route)
  // A discovery pass with unchanged content must not re-key the frame: the key carries `capturedAt`,
  // and a re-keyed frame is a dead projection charged to the same ledger as the transcript chunks
  // (XTRM-1225 review, M1).
  const frames = retainedKeys("frame:").length
  const pass = currentSnapshot()
  assert.ok(pass)
  seedDiscovery(carryCapturedAt(pass, JSON.parse(JSON.stringify(pass)) as typeof pass))
  assert.deepEqual(await get<ThreadPayload>(route), first, "an unchanged discovery pass keeps the frame identical")
  assert.equal(retainedKeys("frame:").length, frames, "an unchanged discovery pass adds no frame")
  // A pass that changes the agent set is a new picture and does get its own capture time.
  const changed = JSON.parse(JSON.stringify(currentSnapshot())) as NonNullable<typeof pass>
  changed.sessions[0].agents[0].name = "renamed"
  changed.sessions[0].capturedAt = 0
  assert.equal(carryCapturedAt(currentSnapshot(), changed).sessions[0].capturedAt, 0,
    "a changed agent set keeps its own capture time")
  for (const key of retainedKeys("frame:")) forget(key)
  assert.deepEqual(await get<ThreadPayload>(route), first, "a regenerated frame keeps its snapshot timestamp")
  assert.ok(first.earlier?.toString().startsWith("h."))
  assert.ok(first.events.every((event) => event.agentId === "%1"))
  assert.deepEqual(first.events.map(name), ["d", "e"], "the tail window holds the newest turns only")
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
  assert.deepEqual(history.map(name), ["a", "b", "c"], "the backfill holds every older record, in order")
  assert.ok(history.every((event) => event.agentId === "%1" && event.chunkEnd))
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
  const health = await get<{
    ok: boolean
    rss: number
    snapshotAgeMs: number | null
    cache: ReturnType<typeof transcriptStats>
    stages: Record<string, { count: number; p50: number; p95: number }>
  }>("/api/health")
  assert.ok(health.ok && health.rss > 0)
  assert.ok(health.cache.bytes <= health.cache.budget)
  assert.ok(health.cache.files[file].chunks >= 1)
  assert.ok(typeof health.cache.skipped.records === "number")
  assert.ok(typeof health.snapshotAgeMs === "number")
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
  // One record fills more than a window, so the cut falls inside it: the tail holds the result row
  // and the call sits on the older side of the cut.
  const gap = record("gap", "call-1", 1, "g".repeat(FLOOR + 200))
  const file = join(dir, "seam.jsonl")
  withBytes(t, FLOOR)
  writeFileSync(file, preamble + call + gap + result)
  const get = await serve(t, { name: "seam", serverId: "test", capturedAt: 0, agents: [agent("%1", file)] })
  const route = "/api/thread?session=seam&p=%251&scope=branch"
  const tail = await get<ThreadPayload>(route)
  assert.deepEqual(tail.events.map((event) => event.kind), ["tool-result"])
  assert.equal(tail.events[0].toolCallId, "call_1")
  assert.ok(tail.earlier, "the tail has an older window to fetch")
  const older = await get<ThreadPayload>(`${route}&before=${tail.earlier}&revision=${tail.revision}`)
  assert.equal(older.events.at(-1)?.kind, "assistant", "the call sits on the older side of the cut")
  assert.ok(!older.events.some((event) => event.kind === "tool-result"), "the result is not in the older page")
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
  // Each record is larger than half the window, so the tail holds exactly the newest one.
  const rows = [big("a", null, 1, 2_200), big("b", "a", 2, 2_200), big("c", "b", 3, 2_200), big("d", "c", 4, 2_200)]
  const file = join(dir, "idempotent.jsonl")
  withBytes(t, FLOOR)
  writeFileSync(file, rows.join(""))
  const get = await serve(t, { name: "idempotent", serverId: "test", capturedAt: 0, agents: [agent("%1", file)] })
  const route = "/api/thread?session=idempotent&p=%251&scope=branch"
  const first = await get<ThreadPayload>(route)
  assert.deepEqual(first.events.map((event) => event.summary.split(" ")[1]), ["d"])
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
  // The same record comes back through the normalizer after its chunk was evicted and re-read;
  // the loss is one loss, so the stderr line must stay one line (XTRM-1225 seconder round).
  const again = normalizeEvent(entry, { id: "%9", name: "loop" }, 3, true)
  assert.equal(again.rawMissing, true)
  assert.equal(warnings.length, 1, "a re-read of the same record does not repeat the warning")
  normalizeEvent(entry, { id: "%9", name: "loop" }, 4, true)
  assert.equal(warnings.length, 2, "a different row is a different loss and is announced")
})

test("a Claude detail that moved warns once across a rotation and re-read", (t) => {
  const file = join(dir, "claude-rotation.jsonl")
  writeFileSync(file, JSON.stringify({
    type: "assistant", uuid: "a1", timestamp: new Date(1).toISOString(),
    message: { id: "m1", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "done" }] },
  }) + "\n")
  const parsed = parseClaudeFile(file)
  assert.equal(parsed.events.length, 1)
  const entry = parsed.events[0]
  // Rotate under the stored locator: the offset still points past the end, so the detail cannot be
  // produced and the panel must say so instead of showing nothing (XTRM-1225 review, L3).
  writeFileSync(file, "")
  const warnings: string[] = []
  const warn = console.warn
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")) }
  t.after(() => { console.warn = warn })
  const first = normalizeClaudeEvent(entry, { id: "%12", name: "c" }, 0, true)
  const second = normalizeClaudeEvent(entry, { id: "%12", name: "c" }, 0, true)
  assert.equal(first.rawMissing, true, "the detail is marked missing, not empty")
  assert.equal(second.rawMissing, true)
  assert.equal(warnings.length, 1, "one lost detail, one warning")
  assert.match(warnings[0], /%12#0/)
})

test("a record larger than the window is stepped over and reported, never an empty thread", async (t) => {
  const small = [record("a", null, 1), record("b", "a", 2), record("c", "b", 3), record("d", "c", 4)]
  const huge = JSON.stringify({
    type: "message", id: "huge", parentId: "b", timestamp: 25,
    message: { role: "user", timestamp: 25, content: [{ type: "text", text: "x".repeat(2 * 1024 * 1024) }] },
  }) + "\n"
  const file = join(dir, "oversized.jsonl")
  writeFileSync(file, small[0] + small[1] + huge + small[2] + small[3])
  // The window lands inside the oversized record, exactly as a real window lands inside a
  // multi-megabyte record (XTRM-1225 review, B1).
  withBytes(t, FLOOR, 400_000)
  seedDiscovery({ sessions: [{ name: "oversized", serverId: "test", capturedAt: 0, agents: [agent("%9", file)] }] })
  const server = createServer((req, res) => void handleApi(req, res))
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => {
    resetDiscovery()
    return new Promise<void>((resolve) => server.close(() => resolve()))
  })
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  async function get(path: string): Promise<ThreadPayload> {
    const res = await fetch(origin + path)
    assert.equal(res.status, 200)
    return res.json() as Promise<ThreadPayload>
  }
  const route = "/api/thread?session=oversized&p=%259&scope=branch"
  const seen = new Set<string>()
  let page = await get(route)
  assert.ok(page.events.length > 0, "the tail window shows the records after the oversized one")
  // The tail window begins inside the oversized record and still visits the ones after it: that is
  // the common mid-file shape, and the page must carry the drop or the view renders it silently
  // (XTRM-1225 seconder, finding 1).
  assert.ok((page.skipped?.records ?? 0) >= 1, "the tail page reports the record it stepped over")
  assert.ok((page.skipped?.bytes ?? 0) >= 2 * 1024 * 1024)
  for (const event of page.events) seen.add(event.summary.split(" ")[1])
  // Three successive backfills: the pre-fix code answered [] with `hasEarlier` true on every one.
  for (let click = 0; click < 3 && page.hasEarlier; click += 1) {
    const cursor = page.earlier
    assert.ok(cursor !== null)
    page = await get(`${route}&before=${cursor}&revision=${page.revision}`)
    for (const event of page.events) seen.add(event.summary.split(" ")[1])
    if (!page.events.length) {
      assert.equal(page.hasEarlier, false, "an empty page is only ever answered with no way back")
    }
  }
  const ids = [...seen]
  for (const id of ["a", "b", "c", "d"]) assert.ok(ids.includes(id), `record ${id} stays reachable`)
  const health = await get("/api/health") as unknown as { cache: ReturnType<typeof transcriptStats> }
  assert.ok(health.cache.skipped.records >= 1, "the skipped record is counted for /api/health")
  assert.ok(health.cache.skipped.bytes >= 2 * 1024 * 1024)
})

test("two records too large for a window are counted twice, on the page and in /api/health", async (t) => {
  // The page used to keep one skip per agent, so two oversized records in one file read as one
  // (XTRM-1225 seconder round). Both counters now come from the reader's per-file accounting.
  const small = [record("a", null, 1), record("b", "a", 2), record("c", "b", 3), record("d", "c", 4)]
  const huge = (id: string) => JSON.stringify({
    type: "message", id, parentId: "b", timestamp: 25,
    message: { role: "user", timestamp: 25, content: [{ type: "text", text: "x".repeat(2 * 1024 * 1024) }] },
  }) + "\n"
  const file = join(dir, "two-oversized.jsonl")
  writeFileSync(file, small[0] + small[1] + huge("huge1") + small[2] + huge("huge2") + small[3])
  withBytes(t, FLOOR, 400_000)
  seedDiscovery({ sessions: [{ name: "two", serverId: "test", capturedAt: 0, agents: [agent("%7", file)] }] })
  const server = createServer((req, res) => void handleApi(req, res))
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => {
    resetDiscovery()
    return new Promise<void>((resolve) => server.close(() => resolve()))
  })
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const get = async (path: string) => {
    const res = await fetch(origin + path)
    assert.equal(res.status, 200)
    return res.json() as Promise<ThreadPayload>
  }
  const route = "/api/thread?session=two&p=%257&scope=branch"
  const base = transcriptStats().skipped
  let page = await get(route)
  for (let click = 0; click < 6 && page.hasEarlier; click += 1) {
    page = await get(`${route}&before=${page.earlier}&revision=${page.revision}`)
  }
  const settled = await get(route)
  assert.equal(settled.skipped?.records, 2, "both oversized records reach the page")
  assert.ok((settled.skipped?.bytes ?? 0) >= 4 * 1024 * 1024)
  const health = await get("/api/health") as unknown as { cache: ReturnType<typeof transcriptStats> }
  // Compared against what HEALTH reports for this thread, not against `transcriptStats()` — which is the
  // same function health calls, so the old assertion could pass with the page and health disagreeing.
  assert.equal(health.cache.skipped.records - base.records, settled.skipped?.records, "health counted what the page names, once")
  assert.equal(health.cache.skipped.bytes - base.bytes, settled.skipped?.bytes, "byte for byte too")
})

test("a long run of unreadable records does not hide the readable rows behind it", async (t) => {
  // The reviewer's blocker: the walk stepped back one WINDOW per attempt and gave up after 16, so a
  // run of 20 or 40 contiguous records too large for one window left an empty page with
  // `hasEarlier: false` and every row behind the run unreachable. The bound is now on records, and
  // each step lands on a record boundary, so the whole run costs one seek per record and the rows
  // behind it stay reachable. The earlier version of this test pinned the loss as intended.
  for (const run of [20, 40]) {
    const blocked = Array.from({ length: run }, (_, index) => JSON.stringify({
      type: "message", id: `o${index}`, parentId: null, timestamp: 10 + index,
      message: { role: "user", timestamp: 10 + index, content: [{ type: "text", text: "y".repeat(6 * 1024) }] },
    }) + "\n").join("")
    const file = join(dir, `blocked-${run}.jsonl`)
    writeFileSync(file, big("a", null, 1) + big("b", "a", 2) + blocked + big("c", "b", 3) + big("d", "c", 4))
    withBytes(t, FLOOR, 4_000_000)
    const get = await serveThreads(t, {
      name: `blocked${run}`, serverId: "test", capturedAt: 0, agents: [agent(`%2${run}`, file)],
    })
    const route = `/api/thread?session=blocked${run}&p=%252${run}&scope=branch`
    const seen: string[] = []
    let page = await get<ThreadPayload>(route)
    assert.deepEqual(page.events.map((event) => event.summary.split(" ")[1]), ["c", "d"], `${run} unreadable records: the newest rows show`)
    for (let click = 0; click < 6 && page.hasEarlier; click += 1) {
      const cursor = page.earlier
      assert.ok(cursor !== null)
      page = await get<ThreadPayload>(`${route}&before=${encodeURIComponent(String(cursor))}&revision=${encodeURIComponent(page.revision)}`)
      if (!page.events.length) {
        assert.equal(page.hasEarlier, false, "an empty page is only ever answered with no way back")
      }
      seen.push(...page.events.map((event) => event.summary.split(" ")[1]))
    }
    for (const id of ["a", "b"]) assert.ok(seen.includes(id), `${run} unreadable records: record ${id} stays reachable`)
    const health = await get<{ cache: ReturnType<typeof transcriptStats> }>("/api/health")
    assert.ok(health.cache.skipped.records >= run, `${run} unreadable records are counted, not silently dropped`)
  }
})

test("a record boundary walk answers 0 only when nothing readable is left", (t) => {
  // The unit under the HTTP test above: `readableBoundary` returns the end of the nearest record a
  // window can hold, reports each unreadable record it steps over, and returns 0 at the file start.
  const unreadable = Array.from({ length: 20 }, (_, index) => JSON.stringify({
    type: "message", id: `o${index}`, parentId: null, timestamp: index,
    message: { role: "user", timestamp: index, content: [{ type: "text", text: "z".repeat(6 * 1024) }] },
  }) + "\n").join("")
  const file = join(dir, "boundary.jsonl")
  writeFileSync(file, big("a", null, 1) + unreadable)
  withBytes(t, FLOOR)
  const end = Buffer.byteLength(big("a", null, 1) + unreadable)
  assert.equal(readableBoundary(file, end), Buffer.byteLength(big("a", null, 1)), "the run is stepped over in one call")
  assert.equal(readableBoundary(file, Buffer.byteLength(big("a", null, 1))), Buffer.byteLength(big("a", null, 1)), "a record that fits is its own answer")
  const only = join(dir, "boundary-all.jsonl")
  writeFileSync(only, unreadable)
  assert.equal(readableBoundary(only, Buffer.byteLength(unreadable)), 0, "nothing readable means 0, not a wrong boundary")
})

/** The offsets a `before` cursor carries: the property the UI depends on. A single-agent view
 * sends a bare offset; a multi-position cursor is `h.` plus base64url JSON of those positions. */
function cursorEnds(cursor: string | number): number[] {
  if (typeof cursor === "number") return [cursor]
  if (!cursor.startsWith("h.")) return [Number(cursor)]
  const parsed = JSON.parse(Buffer.from(cursor.slice(2), "base64url").toString()) as [string, string, [string, number, string | null][]]
  return parsed[2].map(([, end]) => end)
}

/** The same history cursor, moved to another position: revision and scope are kept, each agent's end is
 * replaced. A bare offset is not a cursor the route accepts, so a deep link has to be rewritten. */
function cursorAt(cursor: string, end: number): string {
  const parsed = JSON.parse(Buffer.from(cursor.slice(2), "base64url").toString()) as [string, string, [string, number, string | null][]]
  const positions = parsed[2].map(([id, , anchor]) => [id, end, anchor] as [string, number, string | null])
  return "h." + Buffer.from(JSON.stringify([parsed[0], parsed[1], positions])).toString("base64url")
}

/** A record the window can never hold: 2 MiB of text against a 4 KiB window. */
function huge(id: string, parentId: string | null, at: number) {
  return JSON.stringify({
    type: "message", id, parentId, timestamp: at,
    message: { role: "user", timestamp: at, content: [{ type: "text", text: "x".repeat(2 * 1024 * 1024) }] },
  }) + "\n"
}

async function serveThreads(
  t: { after: (fn: () => unknown) => void },
  session: Parameters<typeof seedDiscovery>[0]["sessions"][number],
) {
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
    assert.equal(res.status, 200)
    return res.json() as Promise<T>
  }
}

test("the newest record, too large for a window, is named on a page that looks complete", async (t) => {
  // The reviewer's B1a: the tail page answered [a,b,c,d] with `skipped: null` and `hasEarlier: false`
  // while /api/health counted one record, because the retry overwrote the first attempt's skip. The
  // newest record is the one an operator most wants, and it must never go missing unannounced.
  const file = join(dir, "newest-oversized.jsonl")
  writeFileSync(file, record("a", null, 1) + record("b", "a", 2) + record("c", "b", 3) + record("d", "c", 4) + huge("newest", "d", 5))
  withBytes(t, FLOOR, 400_000)
  const get = await serveThreads(t, { name: "newest", serverId: "test", capturedAt: 0, agents: [agent("%5", file)] })
  const route = "/api/thread?session=newest&p=%255&scope=branch"
  const page = await get<ThreadPayload>(route)
  // The four small records fit one window, so the tail steps back once and shows all of them; the
  // 2 MiB record can never be shown and must be named instead of dropped (B1a).
  assert.deepEqual(page.events.map((event) => event.summary.split(" ")[1]), ["a", "b", "c", "d"])
  assert.equal(page.skipped?.records, 1, "the record the tail had to step over is on the page")
  assert.ok((page.skipped?.bytes ?? 0) >= 2 * 1024 * 1024)
  const health = await get<{ cache: ReturnType<typeof transcriptStats> }>("/api/health")
  assert.ok(health.cache.skipped.records >= page.skipped!.records, "health counted at least what the page names")
})

test("a record met only by a backfill click still reaches the payload", async (t) => {
  // The reviewer's B1b: the payload aggregation read tail-chunk skips only, so a record first met on
  // a history page was counted in health and never named. One accumulation closes both halves.
  const tailRows = Array.from({ length: 8 }, (_, i) => big(`c${i}`, i ? `c${i - 1}` : "middle", 10 + i))
  const file = join(dir, "backfill-oversized.jsonl")
  writeFileSync(file, record("a", null, 1) + record("b", "a", 2) + huge("middle", "b", 3) + tailRows.join(""))
  withBytes(t, FLOOR, 800_000)
  const get = await serveThreads(t, { name: "backfill", serverId: "test", capturedAt: 0, agents: [agent("%6", file)] })
  const route = "/api/thread?session=backfill&p=%256&scope=branch"
  const pages: ThreadPayload[] = [await get<ThreadPayload>(route)]
  assert.equal(pages[0].skipped, undefined, "the tail window never met the oversized record")
  let clicks = 0
  while (pages[pages.length - 1].hasEarlier && clicks < 10) {
    clicks += 1
    const last = pages[pages.length - 1]
    pages.push(await get<ThreadPayload>(`${route}&before=${encodeURIComponent(String(last.earlier))}&revision=${encodeURIComponent(last.revision)}`))
  }
  const named = pages.filter((page) => page.skipped?.records)
  assert.equal(named.length > 0, true, "the click that met the oversized record names it")
  assert.equal(Math.max(...pages.map((page) => page.skipped?.records ?? 0)), 1)
  const seen = pages.flatMap((page) => page.events.map((event) => event.summary.split(" ")[1]))
  const expected = ["a", "b", ...tailRows.map((_, i) => `c${i}`)]
  assert.deepEqual(pages.flatMap((page) => page.events.map((event) => event.summary.split(" ")[1])).sort(), [...expected].sort(),
    "every readable record comes back; the oversized one is the only one missing")
  assert.equal(new Set(seen).size, seen.length)
})

test("a page size below one window loses no turn", async (t) => {
  // The reviewer's M4: with `limit=1` over 12 turn pairs the walk returned u11,u10,u9,u8,u5,u4,u1,u0
  // and dropped u2,u3,u6,u7 for good, because the branch anchor carried the window's oldest record
  // instead of the oldest row the page showed.
  const file = join(dir, "small-pages.jsonl")
  let body = ""
  let parent: string | null = null
  const expected: string[] = []
  for (let i = 0; i < 12; i += 1) {
    for (const role of ["user", "assistant"]) {
      const id = `u${i}-${role[0]}`
      expected.push(id)
      body += JSON.stringify({
        type: "message", id, parentId: parent, timestamp: 1_000 + (i * 2 + (role === "user" ? 0 : 1)) * 100,
        message: { role, timestamp: 1, content: [{ type: "text", text: `${role} ${id} ${"q".repeat(700)}` }] },
      }) + "\n"
      parent = id
    }
  }
  writeFileSync(file, body)
  withBytes(t, FLOOR, 400_000)
  const get = await serveThreads(t, { name: "pages", serverId: "test", capturedAt: 0, agents: [agent("%4", file)] })
  const route = "/api/thread?session=pages&p=%254&scope=branch&limit=1"
  assert.equal(expected.length, 24)
  const pages: ThreadPayload[] = [await get<ThreadPayload>(route)]
  let clicks = 0
  while (pages[pages.length - 1].hasEarlier && clicks < 40) {
    clicks += 1
    const last = pages[pages.length - 1]
    pages.push(await get<ThreadPayload>(`${route}&before=${encodeURIComponent(String(last.earlier))}&revision=${encodeURIComponent(last.revision)}`))
  }
  const seen = pages.flatMap((page) => page.events.map((event) => event.summary.split(" ")[1]))
  assert.deepEqual(pages.slice().reverse().flatMap((page) => page.events.map((event) => event.summary.split(" ")[1])), expected,
    "every turn comes back exactly once, newest first")
  // The three properties the view rests on, now that the cursor carries `firstKept.parentId` instead
  // of the window's oldest row.
  // The first cursor is the compact single-position form the view starts from; every ordered `h.`
  // cursor after it must step strictly back or the walk can revisit a page.
  const ordered = pages.map((page) => page.earlier).filter((cursor): cursor is string => typeof cursor === "string")
  const ends = ordered.flatMap((cursor) => cursorEnds(cursor))
  for (let i = 1; i < ends.length; i += 1) assert.ok(ends[i] < ends[i - 1], `cursor walks back: ${ends[i - 1]} then ${ends[i]}`)
  const repeat = await get<ThreadPayload>(`${route}&before=${encodeURIComponent(String(pages[0].earlier))}&revision=${encodeURIComponent(pages[0].revision)}`)
  assert.deepEqual(repeat.events.map((event) => event.summary), pages[1].events.map((event) => event.summary),
    "the same cursor returns the same page")
  assert.equal(new Set(seen).size, seen.length, "no turn is served twice")
})

test("an unusable retention value is refused and named, not swapped for the default", (t) => {
  // The reviewer's M3: 1 was raised to the floor with a warning, but 0, abc and -5 fell back to the
  // 1 MiB default in silence, so a wrong value looked like an accepted setting.
  const warnings: string[] = []
  const warn = console.warn
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")) }
  t.after(() => { console.warn = warn })
  const key = "THREADS_TAIL_BYTES"
  const old = process.env[key]
  t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old })
  for (const value of ["0", "abc", "-5", "1"]) {
    process.env[key] = value
    assert.equal(windowBytes(), FLOOR, `${value} is raised to the floor`)
  }
  assert.equal(warnings.length, 4, "each refused value is named once, with the value that was set")
  assert.match(warnings[1], /THREADS_TAIL_BYTES=abc/)
  process.env[key] = "abc"
  assert.equal(windowBytes(), FLOOR)
  assert.equal(warnings.length, 4, "the same refused value is not repeated on every request")
  delete process.env[key]
  assert.ok(windowBytes() > FLOOR, "an unset variable still means the shipped default")
})

test("an unusable cache budget is refused and named too, not only the window", (t) => {
  // The seconder's scope item: only THREADS_TAIL_BYTES had the invalid-value test, so the same
  // silently-swapped-default defect could live on the knob that bounds the whole ledger.
  const warnings: string[] = []
  const warn = console.warn
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")) }
  t.after(() => { console.warn = warn })
  const old = process.env.THREADS_CACHE_BYTES
  t.after(() => { if (old === undefined) delete process.env.THREADS_CACHE_BYTES; else process.env.THREADS_CACHE_BYTES = old })
  // A raised budget can also draw the separate "smaller than one window" warning; the refusal is the
  // line this test is about, so count those.
  const refusals = () => warnings.filter((line) => line.includes("refused and raised to"))
  for (const value of ["0", "abc", "-1", "12"]) {
    process.env.THREADS_CACHE_BYTES = value
    assert.equal(budget(), FLOOR, `${value} is raised to the floor`)
  }
  assert.equal(refusals().length, 4, "each refused value is named once, with the value that was set")
  assert.match(refusals()[1], /THREADS_CACHE_BYTES=abc/)
  process.env.THREADS_CACHE_BYTES = "abc"
  assert.equal(budget(), FLOOR)
  assert.equal(refusals().length, 4, "the same refused value is not repeated on every request")
  delete process.env.THREADS_CACHE_BYTES
  assert.ok(budget() > FLOOR, "an unset variable still means the shipped default")
})

test("the skip totals keep moving past the dedupe ceiling instead of freezing", async (t) => {
  // The reviewer's minor: past COUNTED_LIMIT distinct records the accounting stopped, so the totals
  // read as "the loss stopped" while the comment claimed the excess had been announced. The totals
  // now always move and the ceiling itself is announced once.
  const warnings: string[] = []
  const warn = console.warn
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")) }
  t.after(() => { console.warn = warn })
  const run = COUNTED_LIMIT + 40
  const blocked = Array.from({ length: run }, (_, index) => JSON.stringify({
    type: "message", id: `o${index}`, parentId: null, timestamp: index,
    message: { role: "user", timestamp: index, content: [{ type: "text", text: "w".repeat(5 * 1024) }] },
  }) + "\n").join("")
  const file = join(dir, "ceiling.jsonl")
  writeFileSync(file, big("a", null, 1) + blocked + big("z", "a", 2))
  withBytes(t, FLOOR, 4_000_000)
  const get = await serveThreads(t, { name: "ceiling", serverId: "test", capturedAt: 0, agents: [agent("%9", file)] })
  const route = "/api/thread?session=ceiling&p=%259&scope=branch"
  let page = await get<ThreadPayload>(route)
  // Each request crosses at most MAX_SKIP_RECORDS records, so reaching the row behind the run needs
  // several clicks: the point is that they keep making progress.
  for (let click = 0; click < 10 && page.hasEarlier && !page.events.some((event) => event.summary.split(" ")[1] === "a"); click += 1) {
    page = await get<ThreadPayload>(`${route}&before=${encodeURIComponent(String(page.earlier))}&revision=${encodeURIComponent(page.revision)}`)
  }
  assert.ok(page.events.some((event) => event.summary.split(" ")[1] === "a"), "the row behind the run is reachable")
  assert.ok(transcriptStats().skipped.records > COUNTED_LIMIT, `the total passed the ceiling: ${transcriptStats().skipped.records}`)
  // Exactly once per file, and the per-record lines stop at the ceiling: a transcript full of
  // unreadable records must not fill the log, and the ceiling itself must be visible (XTRM-1225
  // review 6140806903, item 7).
  const ceilingLines = warnings.filter((line) => line.includes("already exceed one window"))
  assert.equal(ceilingLines.length, 1, `the ceiling is announced exactly once: ${ceilingLines.length}`)
  assert.equal(warnings.filter((line) => line.includes("too large for the")).length, COUNTED_LIMIT, "per-record lines stop at the ceiling")
  const health = await get<{ cache: ReturnType<typeof transcriptStats> }>("/api/health")
  assert.equal(health.cache.skipped.records, transcriptStats().skipped.records, "health reads the same total")
})

test("a clean thread sends no skipped field, and a skipped one sends the shape the view reads", async (t) => {
  // The client renders `SkippedRecords` from `payload.skipped`. The accounting moved from a chunk
  // field to a per-file count; what crosses the wire must not move with it.
  const clean = join(dir, "wire-clean.jsonl")
  const dirty = join(dir, "wire-dirty.jsonl")
  writeFileSync(clean, record("a", null, 1) + record("b", "a", 2))
  writeFileSync(dirty, record("a", null, 1) + record("b", "a", 2) + huge("c", "b", 3))
  withBytes(t, FLOOR, 400_000)
  const get = await serveThreads(t, {
    name: "wire",
    serverId: "test",
    capturedAt: 0,
    agents: [agent("%3", clean), { ...agent("%7", dirty), windowIndex: 1, paneIndex: 1 }],
  })
  const plain = await get<ThreadPayload>("/api/thread?session=wire&p=%253&scope=branch")
  assert.equal("skipped" in plain, false, "a clean thread carries no skipped field at all")
  assert.deepEqual(plain.events.map((event) => event.summary.split(" ")[1]), ["a", "b"])
  const lossy = await get<ThreadPayload>("/api/thread?session=wire&p=%257&scope=branch")
  assert.deepEqual(lossy.events.map((event) => event.summary.split(" ")[1]), ["a", "b"])
  assert.deepEqual(Object.keys(lossy.skipped ?? {}).sort(), ["bytes", "records"], "the view reads exactly these two names")
  assert.equal(typeof lossy.skipped?.records, "number")
  assert.equal(typeof lossy.skipped?.bytes, "number")
})

test("a second walk over the same unreadable run does not count it again", (t) => {
  // The reviewer's item 2: the bookkeeping was a SET of offsets bounded at 4096, so past the ceiling
  // a re-read counted the same record again and the total walked from 4216 to 4338. Coverage is an
  // interval per file now, so a descending walk, a second click and the interleaved activation view
  // cost nothing and memory is O(files).
  const file = join(dir, "double-walk.jsonl")
  const run = 4216
  const wide = (id: string, at: number) => JSON.stringify({ type: "message", id, parentId: null, timestamp: at, message: { role: "user", timestamp: at, content: [{ type: "text", text: "w".repeat(5 * 1024) }] } }) + "\n"
  let body = ""
  for (let i = 0; i < run; i += 1) body += wide(`w${i}`, i)
  writeFileSync(file, body)
  withBytes(t, FLOOR, 4_000_000)
  const size = Buffer.byteLength(body)
  const first = transcriptStats().skipped.records
  const walked = walkBoundary(file, size, run + 8)
  assert.equal(walked.end, 0, "the walk reached the file start: every record is unreadable")
  assert.ok(walked.walked >= run, `every record was stepped over once: ${walked.walked}`)
  const afterFirst = transcriptStats().skipped.records
  assert.ok(afterFirst - first >= run, `the first walk counted the run: ${afterFirst - first}`)
  const again = walkBoundary(file, size, run + 8)
  assert.equal(again.end, walked.end, "the same walk reaches the same boundary")
  assert.equal(transcriptStats().skipped.records, afterFirst, "a second walk counts nothing again")
})

test("a record longer than the scan cap is counted once, without claiming the span above it", (t) => {
  // The reviewer's item 5: `recordStart` answered 0 both at the file start and at its 64 MiB cap, so
  // one record above the cap made the caller report the end of the history while readable rows sat
  // below it. The cap is a sentinel now and the skip is recorded.
  const file = join(dir, "scan-cap.jsonl")
  // No trailing newline: the record the walk would step over ends at the file end, and its start is
  // more than the 64 MiB scan cap away, which is the case that used to answer "file start".
  const cap = JSON.stringify({ type: "message", id: "cap", parentId: "a", timestamp: 2, message: { role: "user", timestamp: 2, content: [{ type: "text", text: "c".repeat(65 * 1024 * 1024) }] } })
  const body = record("a", null, 1) + cap
  writeFileSync(file, body)
  withBytes(t, FLOOR, 4_000_000)
  const before = transcriptStats().skipped.records
  const walked = walkBoundary(file, Buffer.byteLength(body), 8)
  assert.equal(walked.end, UNREADABLE, "the walk names the cap instead of the file start")
  // Exact, not a proxy: one record, booked as the floor of its length (the cap plus one byte), and a
  // second walk over it adds nothing (XTRM-1225 review 6140806903, B1 / XTRM-1240).
  assert.equal(transcriptStats().skipped.records, before + 1, "the unreadable record is counted once")
  const afterFirst = transcriptStats().skipped
  assert.ok(walkBoundary(file, Buffer.byteLength(body), 8).walked >= 1)
  assert.deepEqual(transcriptStats().skipped, afterFirst, "a repeat walk counts nothing again")
})

test("a header record beyond the read bound is unread, not absent", () => {
  // The reviewer's item 4: searching the first 512 KiB and finding nothing answered "no worktree",
  // which is a claim about the file the read never earned. `partial` carries the difference, and the
  // answer is memoised and charged like the rest.
  const plain = join(dir, "header-plain.jsonl")
  const cwd = "/home/example/dev/xtrm/.xtrm/worktrees/xtrm-xt-pi-worker"
  writeFileSync(plain, JSON.stringify({ type: "session", version: 3, id: "h", timestamp: "2026-12-01T10:00:00.000Z", cwd }) + "\n" + record("a", null, 1))
  const header = readSessionHeader(plain)
  assert.equal(header.worktree, cwd)
  assert.equal(header.partial, false, "a header the read reached is exact")
  const bulged = join(dir, "header-bulged.jsonl")
  writeFileSync(bulged, JSON.stringify({ type: "session", version: 3, id: "h", timestamp: "2026-12-01T10:00:00.000Z", pad: "p".repeat(600 * 1024), cwd }) + "\n" + record("a", null, 1))
  const beyond = readSessionHeader(bulged)
  assert.equal(beyond.worktree, null)
  assert.equal(beyond.partial, true, "a header past the bound is unread, not missing")
  assert.equal(readSessionHeader(bulged), beyond, "the unread answer is memoised, not re-read")
})

/** A record padded to exactly `bytes` bytes of source, newline included, so a window cut can be placed. */
function sized(id: string, parentId: string | null, at: number, bytes: number): string {
  const skeleton = (pad: number) =>
    JSON.stringify({ type: "message", id, parentId, timestamp: at, message: { role: "user", timestamp: at, content: [{ type: "text", text: `message ${id} ${"s".repeat(pad)}` }] } })
  const line = skeleton(Math.max(0, bytes - Buffer.byteLength(skeleton(0)) - 1))
  assert.equal(Buffer.byteLength(line) + 1, bytes, "the fixture is exactly the size it says")
  return line + "\n"
}

test("a read books only the record it measured, so the record it walked past is still counted", (t) => {
  // The seconder's item 1, reproduced: two oversized records A [0,6992) and B [6992,11984). A window
  // over [5000,9096) meets A as its leading record and books it; the coverage upper bound used to be
  // the WINDOW edge, so it claimed [0,9096) and the later read of B was deduped for ever. Passing the
  // boundary the read accounted leaves B countable.
  const file = join(dir, "two-oversized-coverage.jsonl")
  const body = sized("a", null, 1, 6992) + sized("b", "a", 2, 4992)
  writeFileSync(file, body)
  withBytes(t, FLOOR, 4_000_000)
  const first = readRecords(file, 5000, 9096, () => {})
  assert.deepEqual(first.skipped, { start: 0, end: 6992 }, "the page names the record it stepped over")
  assert.deepEqual(skipStatsFor(file), { records: 1, bytes: 6992, partial: false }, "booked exactly what it measured")
  const second = readRecords(file, 7000, 11000, () => {})
  assert.deepEqual(second.skipped, { start: 6992, end: 11984 })
  assert.deepEqual(skipStatsFor(file), { records: 2, bytes: 6992 + 4992, partial: false }, "the second record is counted too")
})

test("the process total counts files the page does not show", (t) => {
  // The sentence in README.md used to say a page can never report fewer records than the process
  // counted. The accumulation is per FILE and the total is per PROCESS, so two transcripts with one
  // skipped record each give a page of 1 against a total of 2 — the reading the sentence forbade.
  const a = join(dir, "process-total-a.jsonl")
  const b = join(dir, "process-total-b.jsonl")
  const body = sized("a", null, 1, 6000) + sized("b", "a", 2, 200)
  writeFileSync(a, body)
  writeFileSync(b, body)
  withBytes(t, FLOOR, 4_000_000)
  const before = transcriptStats().skipped.records
  parseSessionFile(a)
  parseSessionFile(b)
  assert.equal(skipStatsFor(a).records, 1, "the page counts only the record its own file holds")
  assert.equal(skipStatsFor(b).records, 1, "and the other file stands on its own")
  assert.ok(
    transcriptStats().skipped.records >= before + 2,
    "the process total counts both files, so it can exceed any one page",
  )
})

test("a record whose start is beyond the scan cap counts once and claims no span", (t) => {
  // The reviewer's B1: N0 139 B, R0 5_257 B, R1 73_400_457 B, N1 139 B, a 4096-byte window and the
  // tail read. R1 is longer than the 64 MiB scan cap, so its start cannot be found; the old accounting
  // booked [0, position), which deduped R0 — a located record — and lost it for ever.
  const file = join(dir, "scan-span.jsonl")
  // 148 is the smallest record this fixture builder makes, so it plays the reviewer's 139-byte N0.
  const n0 = sized("n0", null, 1, 148)
  const r0 = sized("r0", "n0", 2, 5257)
  const body = n0 + r0 + sized("r1", "r0", 3, 73_400_457) + sized("n1", "r1", 4, 148)
  writeFileSync(file, body)
  withBytes(t, FLOOR, 4_000_000)
  const size = Buffer.byteLength(body)
  const r0Start = Buffer.byteLength(n0)
  const r1Start = r0Start + 5257
  assert.equal(size, r1Start + 73_400_457 + 148, "the fixture has the reviewer's shape")
  const read = readRecords(file, size - 4096, size, () => {})
  assert.equal(read.skipped?.start, UNREADABLE, "the page names the record it could not measure")
  assert.deepEqual(skipStatsFor(file), { records: 1, bytes: 64 * 1024 * 1024 + 1, partial: true }, "counted, length booked as a floor")
  const walk = walkBoundary(file, r1Start, 8)
  assert.equal(walk.end, r0Start, "the walk lands on the readable record above the unreadable one")
  assert.deepEqual(skipStatsFor(file), { records: 2, bytes: 64 * 1024 * 1024 + 1 + 5257, partial: true }, "R0 is counted, not absorbed")
  assert.equal(walkBoundary(file, r1Start, 8).end, r0Start)
  assert.deepEqual(skipStatsFor(file), { records: 2, bytes: 64 * 1024 * 1024 + 1 + 5257, partial: true }, "a repeat walk adds nothing")
})

test("a history that ends at an unreadable record says so instead of answering a clean end", async (t) => {
  // The reviewer's B2: `hasEarlier: false` was the only answer, which reads as "the transcript begins
  // here" while a 64 MiB record sits where the readable rows end. The payload carries the reason and
  // the view prints it (src/components/EarlierTurns.tsx `UnreadableEarlier`).
  const file = join(dir, "unreadable-earlier.jsonl")
  const body = sized("n0", null, 1, 148) + sized("r0", "n0", 2, 5257) + sized("r1", "r0", 3, 65 * 1024 * 1024) +
    sized("e", "r1", 4, 700) + sized("f", "e", 5, 700)
  writeFileSync(file, body)
  withBytes(t, FLOOR, 4_000_000)
  const get = await serveThreads(t, { name: "unreadable", serverId: "test", capturedAt: 0, agents: [agent("%8", file)] })
  const route = "/api/thread?session=unreadable&p=%258&scope=branch"
  const page = await get<ThreadPayload>(route)
  assert.deepEqual(page.events.map((event) => event.summary.split(" ")[1]), ["e", "f"], "the tail is readable")
  assert.equal(page.hasEarlier, true, "the tail still has history below it")
  const click = await get<ThreadPayload>(`${route}&before=${encodeURIComponent(String(page.earlier))}&revision=${encodeURIComponent(page.revision)}`)
  assert.deepEqual(click.events, [], "nothing below the unreadable record can be read")
  assert.equal(click.hasEarlier, false)
  assert.equal(click.unreadableEarlier, true, "and the payload says why, instead of a clean end")
  assert.ok((click.skipped?.records ?? 0) >= 1, "the record is still counted on the page")
})

test("the header memo is validated against the record, not against the file's metadata", () => {
  // The reviewer's M1: `dev:ino:size:mtimeMs` invalidates on every append, so a per-poll read of the
  // header cost 512 KiB per activation per pass. The memo now compares the first record's own text, so
  // an append costs one small read and an in-place rewrite is still caught — even when the inode, size
  // AND write time are all unchanged.
  const file = join(dir, "header-rewrite.jsonl")
  const cwd = "/home/example/dev/xtrm/.xtrm/worktrees/xtrm-xt-pi-one"
  const other = "/home/example/dev/xtrm/.xtrm/worktrees/xtrm-xt-pi-two"
  assert.equal(Buffer.byteLength(cwd), Buffer.byteLength(other), "the rewrite keeps the file the same size")
  const header = (worktree: string) => JSON.stringify({ type: "session", version: 3, id: "h", timestamp: "2026-12-01T10:00:00.000Z", cwd: worktree }) + "\n"
  const stamp = 1_700_000_000
  writeFileSync(file, header(cwd) + record("a", null, 1))
  utimesSync(file, stamp, stamp)
  assert.equal(readSessionHeader(file).worktree, cwd)
  appendFileSync(file, record("b", "a", 2))
  // The stamp goes back on BEFORE the read that refreshes the memo, so the memo's metadata describes
  // exactly the state the rewrite below reproduces: same inode, size and write time.
  utimesSync(file, stamp, stamp)
  assert.equal(readSessionHeader(file).worktree, cwd, "an append does not forget the header")
  const before = statSync(file)
  writeFileSync(file, header(other) + record("a", null, 1) + record("b", "a", 2))
  utimesSync(file, stamp, stamp)
  const after = statSync(file)
  assert.equal(after.size, before.size, "same size")
  assert.equal(after.mtimeMs, stamp * 1000, "same write time, so metadata alone cannot detect the rewrite")
  assert.equal(before.mtimeMs, after.mtimeMs)
  assert.equal(readSessionHeader(file).worktree, other, "the rewritten header is read, not the memo")
})

test("an unfinished tail record is not reported as a skip, and completing it reports it once", async (t) => {
  // The seconder's item 5: a torn tail used to be booked as a skip, so the page kept printing a lower
  // bound after the record was complete. An unterminated record is retried on the next poll instead;
  // once it is complete and still larger than a window it is reported, exactly once.
  const file = join(dir, "torn-tail.jsonl")
  const full = sized("torn", "a", 2, 6000)
  const body = full.slice(0, full.length - 1)
  writeFileSync(file, record("a", null, 1) + body.slice(0, body.length - 1))
  withBytes(t, FLOOR, 4_000_000)
  const get = await serveThreads(t, { name: "torn", serverId: "test", capturedAt: 0, agents: [agent("%9", file)] })
  const route = "/api/thread?session=torn&p=%259&scope=branch"
  const counted = transcriptStats().skipped.records
  const torn = await get<ThreadPayload>(route)
  assert.deepEqual(torn.events.map((event) => event.summary.split(" ")[1]), ["a"], "the readable row is shown")
  assert.equal("skipped" in torn, false, "an unfinished record is not a loss and is not reported")
  const health = await get<{ cache: ReturnType<typeof transcriptStats> }>("/api/health")
  assert.equal(health.cache.skipped.records, counted, "and the process total does not move for it")
  // Still growing: two reads with different sizes are not evidence of a final record, so silence holds
  // even though the reader has now seen the same unfinished record twice (XTRM-1225 review 6140806903).
  appendFileSync(file, body.slice(body.length - 1))
  seedDiscovery({
    sessions: [{
      name: "torn", serverId: "test", capturedAt: 0,
      agents: [{ ...agent("%9", file), modifiedAt: statSync(file).mtimeMs, eventCount: 6 }],
    }],
  })
  const growing = await get<ThreadPayload>(route)
  assert.equal("skipped" in growing, false, "a tail that is still growing is not reported")
  appendFileSync(file, "\n")
  // The cache re-reads a file only when discovery reports it changed (`agentKey` carries `modifiedAt`
  // and `eventCount`), so a seeded snapshot must be refreshed the way the 2 s poll would: without
  // this, the reader would answer from a snapshot that still describes the torn file.
  seedDiscovery({
    sessions: [{
      name: "torn", serverId: "test", capturedAt: 0,
      agents: [{ ...agent("%9", file), modifiedAt: statSync(file).mtimeMs, eventCount: 2 }],
    }],
  })
  const done = await get<ThreadPayload>(route)
  assert.deepEqual(done.events.map((event) => event.summary.split(" ")[1]), ["a"])
  assert.equal(done.skipped?.records, 1, "the completed record is larger than a window, so it is named")
  assert.ok((done.skipped?.bytes ?? 0) >= 6000)
  const again = await get<ThreadPayload>(route)
  assert.equal(again.skipped?.records, 1, "and it is named once, not once per read")
})

test("a tail that stopped growing is reported instead of swallowed", async (t) => {
  // The other half of item 5 (XTRM-1225 review 6140806903): silence is right only while the file grows —
  // the record is being written and the next poll retries it. A size that does not move across two reads
  // means the writer died mid-record, and a record no window can hold must then be named.
  const file = join(dir, "stable-tail.jsonl")
  const full = sized("final", "a", 2, 6000)
  writeFileSync(file, record("a", null, 1) + full.slice(0, full.length - 1))
  withBytes(t, FLOOR, 4_000_000)
  const get = await serveThreads(t, { name: "stable", serverId: "test", capturedAt: 0, agents: [agent("%11", file)] })
  const route = "/api/thread?session=stable&p=%2511&scope=branch"
  const counted = transcriptStats().skipped.records
  const growing = await get<ThreadPayload>(route)
  assert.deepEqual(growing.events.map((event) => event.summary.split(" ")[1]), ["a"], "the readable row is shown")
  assert.equal("skipped" in growing, false, "while the file may still be growing, nothing is claimed")
  // No discovery change here on purpose: the reader itself looks at an open tail once more, so a single
  // size across two reads is what turns an unfinished record into a final one.
  const stable = await get<ThreadPayload>(route)
  assert.equal(stable.skipped?.records, 1, "a tail that stopped growing is reported")
  assert.ok((stable.skipped?.bytes ?? 0) >= 5999, "and the bytes are measured, not a floor")
  assert.deepEqual(stable.events.map((event) => event.summary.split(" ")[1]), ["a"], "and the readable row is still there")
  const again = await get<ThreadPayload>(route)
  assert.equal(again.skipped?.records, 1, "reported once, not once per poll")
  assert.equal(transcriptStats().skipped.records, counted + 1, "and counted once")
})

test("a growing tail inside a live chunk stays silent, and stops being silent when it stops growing", async (t) => {
  // The size check that turns "still writing" into "final" is only reached when the chunk survives the
  // growth, which needs a file long enough that the chunk is not reset (XTRM-1225 review 6140806903).
  const file = join(dir, "grown-tail.jsonl")
  let text = ""
  for (let index = 0; index < 200; index += 1) text += record(`r${index}`, index ? `r${index - 1}` : null, index + 1)
  const tail = sized("would-be", "r199", 500, 500)
  const body = tail.slice(0, tail.length - 1)
  writeFileSync(file, text + body.slice(0, body.length - 1))
  withBytes(t, FLOOR, 4_000_000)
  const get = await serveThreads(t, { name: "grown", serverId: "test", capturedAt: 0, agents: [agent("%13", file)] })
  const route = "/api/thread?session=grown&p=%2513&scope=branch"
  const grow = async (bytes: string) => {
    appendFileSync(file, bytes)
    seedDiscovery({
      sessions: [{
        name: "grown", serverId: "test", capturedAt: 0,
        agents: [{ ...agent("%13", file), modifiedAt: statSync(file).mtimeMs, eventCount: 201 }],
      }],
    })
  }
  const first = await get<ThreadPayload>(route)
  assert.equal("skipped" in first, false, "an unfinished record is not reported")
  // Nine body bytes: less than the tail margin, so the chunk keeps its position instead of resetting.
  await grow(body.slice(body.length - 9, body.length - 1))
  const growing = await get<ThreadPayload>(route)
  assert.equal("skipped" in growing, false, "a file that grew between two reads is still being written")
  const stable = await get<ThreadPayload>(route)
  assert.equal(stable.skipped?.records, 1, "the same size across two reads makes the record final")
  assert.ok((stable.skipped?.bytes ?? 0) >= 499, "and its length is measured")
  const after = await get<ThreadPayload>(route)
  assert.equal(after.skipped?.records, 1, "reported once, not once per poll")
  assert.equal(after.events.length, first.events.length, "and the readable rows are untouched")
})

test("a click that spends its whole budget never claims the end of the history", async (t) => {
  // XTRM-1225 review 6141790232, item 5 (second half): an exhausted budget must not make an empty
  // page read as "the transcript begins here" while rows sit behind it. The claim under test is the
  // one that can be wrong: every empty answer carries either a cursor pointing down or the reason it
  // cannot, and the rows above the run are shown before the walk ends. The rows behind the run must
  // fit a window, or stepping over them is the only honest answer.
  const file = join(dir, "budgeted-backfill.jsonl")
  const body = [record("a", null, 1), record("b", "a", 1)]
  for (let index = 0; index < MAX_SKIP_RECORDS + 76; index += 1) body.push(sized(`n${index}`, null, 1, 5_000))
  body.push(record("e", null, 1), record("f", "e", 1))
  writeFileSync(file, body.join(""))
  withBytes(t, FLOOR, 4_000_000)
  const get = await serveThreads(t, { name: "budgeted", serverId: "test", capturedAt: 0, agents: [agent("%18", file)] })
  const route = "/api/thread?session=budgeted&p=%2518&scope=branch"
  let page = await get<ThreadPayload>(route)
  const seen: string[] = page.events.map((event) => event.summary.split(" ")[1])
  let ended = false
  for (let click = 0; click < 24; click += 1) {
    if (page.events.length === 0) {
      const explained = page.hasEarlier === true || page.unreadableEarlier === true
      assert.equal(explained, true, `an empty page after ${click} clicks must point down or say why (${page.hasEarlier} / ${page.unreadableEarlier === true})`)
    }
    if (page.earlier === null) {
      ended = true
      break
    }
    page = await get<ThreadPayload>(`${route}&before=${encodeURIComponent(String(page.earlier))}`)
    seen.push(...page.events.map((event) => event.summary.split(" ")[1]))
  }
  assert.equal(ended, true, "the walk reaches a terminal answer instead of looping")
  if (page.unreadableEarlier !== true) {
    assert.deepEqual(seen.slice(-2), ["a", "b"], "and it shows the rows behind the run before it ends")
  }
})

test("a tail that goes final never hides the skip the chunk already carried", async (t) => {
  // The seconder's item 1: `chunk.skipped ??= reportSkip(...)` skipped the call itself when the chunk
  // already carried a skip, so a tail that stopped growing was never counted — the page and
  // /api/health kept the older figure and two distinct records shared one count.
  const file = join(dir, "carried-skip.jsonl")
  let text = record("a", null, 1) + huge("big", "a", 2)
  for (let index = 0; index < 200; index += 1) text += record(`r${index}`, index ? `r${index - 1}` : "a", index + 3)
  writeFileSync(file, text)
  // A 1 MiB window so the tail page meets the 2 MiB record as its leading record: the chunk steps over
  // it and carries that skip for its whole life.
  withBytes(t, 1024 * 1024, 8_000_000)
  const get = await serveThreads(t, { name: "carried", serverId: "test", capturedAt: 0, agents: [agent("%14", file)] })
  const route = "/api/thread?session=carried&p=%2514&scope=branch"
  const counted = transcriptStats().skipped.records
  const first = await get<ThreadPayload>(route)
  assert.equal(first.skipped?.records, 1, "the record the window stepped over is named")
  assert.ok((first.skipped?.bytes ?? 0) > 2 * 1024 * 1024, "with its measured length")
  // A record still being written, appended after the chunk has taken its position: small enough that the
  // chunk survives the growth, so the skip it carries is still there when the tail is finalised.
  const pending = sized("would-be", "r199", 500, 6000)
  appendFileSync(file, pending.slice(0, pending.length - 1))
  seedDiscovery({
    sessions: [{
      name: "carried", serverId: "test", capturedAt: 0,
      agents: [{ ...agent("%14", file), modifiedAt: statSync(file).mtimeMs, eventCount: 202 }],
    }],
  })
  const growing = await get<ThreadPayload>(route)
  assert.equal(growing.skipped?.records, 1, "a growing tail adds nothing yet")
  const stable = await get<ThreadPayload>(route)
  assert.equal(stable.skipped?.records, 2, "a finalised tail is counted even though the chunk already held a skip")
  assert.ok((stable.skipped?.bytes ?? 0) > 2 * 1024 * 1024 + 5000, "and its length is added to the total")
  const health = await get<{ cache: { skipped: { records: number; bytes: number } } }>("/api/health")
  // The process totals carry earlier tests' figures, so agreement is checked as the same delta.
  assert.equal(health.cache.skipped.records - counted, 2, "/api/health counts the same two records as the page")
})

test("an unfinished record whose start is past the scan cap books the floor, not an empty range", async (t) => {
  // The seconder's item 2: the finalisation reported `[chunk.tailOpen, size)`, but the reader answers
  // `recordAfter` — the file size — when the record's start is beyond the scan cap, so the report booked
  // `[size, size)`: one record, zero bytes, while the comment promised a floor.
  const file = join(dir, "unfinished-unmeasured.jsonl")
  writeFileSync(file, record("a", null, 1))
  appendFileSync(file, Buffer.alloc(65 * 1024 * 1024, 0x78))
  withBytes(t, FLOOR, 4_000_000)
  const get = await serveThreads(t, { name: "unmeasured", serverId: "test", capturedAt: 0, agents: [agent("%15", file)] })
  const route = "/api/thread?session=unmeasured&p=%2515&scope=branch"
  const counted = transcriptStats().skipped.records
  const countedBytes = transcriptStats().skipped.bytes
  const growing = await get<ThreadPayload>(route)
  assert.equal("skipped" in growing, false, "while the file may still be growing, nothing is claimed")
  const stable = await get<ThreadPayload>(route)
  assert.equal(stable.skipped?.records, 1, "the record is counted once it is final")
  assert.equal(stable.skipped?.bytes, 64 * 1024 * 1024 + 1, "and its length is booked as the explicit floor")
  const health = await get<{ cache: { skipped: { records: number; bytes: number } } }>("/api/health")
  assert.equal(health.cache.skipped.records, counted + 1, "/api/health agrees")
  // The process totals carry earlier tests' figures, so the floor is checked as a delta.
  assert.equal(health.cache.skipped.bytes - countedBytes, 64 * 1024 * 1024 + 1, "and books the same floor, not a zero-length span")
})

test("a newline arriving on an unreadable tail does not count it a second time", async (t) => {
  // XTRM-1225 review 6141790232, item 1: `coverage.blind` deduped on the record's END, so the same
  // 65 MiB record was booked once as `[start, end)` and again as `[start, end + 1)` when its newline
  // arrived — two records, 134,217,730 bytes for one. The end of a DIFFERENT unreadable record is more
  // than one scan cap away, which is what the threshold now separates.
  const file = join(dir, "unreadable-newline.jsonl")
  writeFileSync(file, record("a", null, 1))
  appendFileSync(file, Buffer.alloc(65 * 1024 * 1024, 0x78))
  withBytes(t, FLOOR, 4_000_000)
  const get = await serveThreads(t, { name: "newline", serverId: "test", capturedAt: 0, agents: [agent("%16", file)] })
  const route = "/api/thread?session=newline&p=%2516&scope=branch"
  const floor = 64 * 1024 * 1024 + 1
  const counted = transcriptStats().skipped
  await get<ThreadPayload>(route)
  const stable = await get<ThreadPayload>(route)
  assert.equal(stable.skipped?.records, 1, "the final record is counted once")
  assert.equal(stable.skipped?.bytes, floor, "and booked at the floor")
  // The one byte that completes the record, and the discovery change a poll would see with it.
  appendFileSync(file, "\n")
  seedDiscovery({
    sessions: [{
      name: "newline", serverId: "test", capturedAt: 0,
      agents: [{ ...agent("%16", file), modifiedAt: statSync(file).mtimeMs, eventCount: 2 }],
    }],
  })
  const completed = await get<ThreadPayload>(route)
  assert.equal(completed.skipped?.records, 1, "the same record, now terminated, is still one record")
  assert.equal(completed.skipped?.bytes, floor, "and its booked length does not double")
  assert.equal(transcriptStats().skipped.records - counted.records, 1, "/api/health counted one record too")
  assert.equal(transcriptStats().skipped.bytes - counted.bytes, floor, "and booked one floor, not two")
})

test("two unreadable records a cap apart are counted as two", (t) => {
  // The other half of item 1: the threshold must not swallow a genuinely different record. Two
  // unreadable records are each longer than the cap, so their ends are more than a cap apart.
  const file = join(dir, "two-unreadable.jsonl")
  const big = (id: string, at: number) => JSON.stringify({
    type: "message", id, parentId: null, timestamp: at,
    message: { role: "user", timestamp: at, content: [{ type: "text", text: "x".repeat(65 * 1024 * 1024) }] },
  }) + "\n"
  const first = big("r1", 2)
  writeFileSync(file, record("a", null, 1) + first + big("r2", 3))
  withBytes(t, FLOOR, 4_000_000)
  const r1Start = Buffer.byteLength(record("a", null, 1))
  const floor = 64 * 1024 * 1024 + 1
  // A window deep inside R1 first, then one deep inside R2: ascending ends, as an ascending walk. The
  // scan cap is measured BACKWARD from the window, so a record's start is only unmeasurable when the
  // window sits more than a cap past that start.
  const r1End = r1Start + Buffer.byteLength(first)
  readRecords(file, r1End - 2000, r1End - 1000, () => {})
  assert.deepEqual(skipStatsFor(file), { records: 1, bytes: floor, partial: true }, "the first unreadable record is counted")
  const r2End = Buffer.byteLength(record("a", null, 1) + first + big("r2", 3))
  readRecords(file, r2End - 2000, r2End - 1000, () => {})
  assert.deepEqual(skipStatsFor(file), { records: 2, bytes: floor * 2, partial: true }, "and the one behind it is counted as its own")
})

test("a backfill that meets an unreadable record inside its walk says so too", async (t) => {
  // XTRM-1225 review 6141790232, item 2: only the FIRST step of the backfill walk guarded the
  // unreadable case, so an unreadable record met after an empty parse fell through to the clean-end
  // answer while readable rows sat below it. An empty parse needs a window that holds no complete
  // record: here it starts inside one record longer than the window, whose own start is the boundary
  // the walk then steps below — and the record below that is longer than the scan cap.
  const file = join(dir, "unreadable-in-walk.jsonl")
  const big = JSON.stringify({
    type: "message", id: "r1", parentId: null, timestamp: 1,
    message: { role: "user", timestamp: 1, content: [{ type: "text", text: "x".repeat(65 * 1024 * 1024) }] },
  }) + "\n"
  const head = record("a", null, 1)
  const body = head + big + sized("x", "a", 5, 8000) + record("c", null, 3) + record("d", "c", 4)
  writeFileSync(file, body)
  withBytes(t, FLOOR, 4_000_000)
  const get = await serveThreads(t, { name: "walking", serverId: "test", capturedAt: 0, agents: [agent("%17", file)] })
  const route = "/api/thread?session=walking&p=%2517&scope=branch"
  const page = await get<ThreadPayload>(route)
  assert.deepEqual(page.events.map((event) => event.summary.split(" ")[1]), ["c", "d"], "the tail page shows the rows above the run")
  assert.equal(page.hasEarlier, true, "and it offers the click")
  // One window inside the 8000-byte record: no complete record, so the walk steps below its own start.
  const boundary = Buffer.byteLength(head + big) + 4096
  // The cursor carries revision, scope and one position per agent, so it is rewritten rather than built:
  // a bare offset is not a cursor the route accepts, and it lands the reader back on the tail page.
  const click = await get<ThreadPayload>(`${route}&before=${encodeURIComponent(cursorAt(String(page.earlier), boundary))}`)
  assert.equal(click.events.length, 0, "nothing readable is left behind the unreadable record")
  assert.equal(click.hasEarlier, false, "so there is no cursor to offer")
  assert.equal(click.unreadableEarlier, true, "but the page says why, instead of reading as the start of the transcript")
})

test("a tail that finalised stops reporting itself as unterminated", (t) => {
  // XTRM-1225 review 6141790232, item 3: the cached parse was returned on unchanged metadata, so a
  // stale `unterminated: true` survived the read that cleared the chunk's open tail — and the row's
  // `tailOpen` then made every discovery poll re-merge the file.
  const file = join(dir, "tail-flag.jsonl")
  const full = sized("final", "a", 2, 6000)
  writeFileSync(file, record("a", null, 1) + full.slice(0, full.length - 1))
  withBytes(t, FLOOR, 4_000_000)
  const first = parseSessionFile(file)
  assert.equal(first.unterminated, true, "a record still being written is open")
  const second = parseSessionFile(file)
  assert.equal(second.unterminated, undefined, "the read that finalised the tail says so")
  assert.notEqual(second, first, "and the stale parse is not handed out again")
  const third = parseSessionFile(file)
  assert.equal(third.unterminated, undefined, "a later read keeps saying so")
  assert.deepEqual(third.events.map((event) => event.id), ["a"], "the readable record is untouched")
})

test("an unreadable record that keeps growing is counted once, not once per scan cap", (t) => {
  // XTRM-1225 round 7, MAJOR: the distance between two marks was doing the work of evidence. A
  // record that grows past the scan cap moves its end by more than a cap, so a distance rule booked
  // the same record again on every growth; the byte at the mark cannot be fooled that way. The walk
  // is the path that sees an unreadable record while the tail read still calls it unfinished.
  const file = join(dir, "growing-unreadable.jsonl")
  const head = record("a", null, 1)
  const payload = (bytes: number) =>
    '{"type":"message","id":"r1","parentId":null,"timestamp":1,"message":{"role":"user","timestamp":1,"content":[{"type":"text","text":"' +
    "x".repeat(bytes) + '"}]}}'
  writeFileSync(file, head + payload(68 * 1024 * 1024))
  withBytes(t, FLOOR, 4_000_000)
  const floor = 64 * 1024 * 1024 + 1
  const counted = transcriptStats().skipped
  const size = statSync(file).size
  const first = walkBoundary(file, size, 8)
  assert.equal(first.end, UNREADABLE, "the record's start is beyond the scan cap")
  assert.equal(transcriptStats().skipped.records - counted.records, 1, "the first walk books it once")
  assert.equal(transcriptStats().skipped.bytes - counted.bytes, floor, "and books the floor of its length")
  const once = transcriptStats().skipped
  walkBoundary(file, size, 8)
  assert.deepEqual(transcriptStats().skipped, once, "a second walk at the same size adds nothing")
  // The same record, still unterminated, now grown by another scan cap: its end moved by more than a
  // cap, which is exactly the case a distance threshold gets wrong.
  appendFileSync(file, "x".repeat(68 * 1024 * 1024))
  const grown = statSync(file).size
  walkBoundary(file, grown, 8)
  walkBoundary(file, grown, 8)
  assert.deepEqual(transcriptStats().skipped, once, "a record that grew is still one record")
})

test("a run of windows that parse to nothing points down instead of ending the history", async (t) => {
  // XTRM-1225 round 7, MINOR: the backfill loop could run out of attempts rather than out of budget,
  // and that exhaustion fell through to the clean-end answer while readable rows sat below it. Blank
  // records fit a window and parse to no event, so each attempt costs one window and no records.
  const file = join(dir, "blank-run.jsonl")
  const blank = " ".repeat(99) + "\n"
  const body = record("a", null, 1) + record("b", "a", 1) + blank.repeat(50_000) + record("e", null, 1) + record("f", "e", 1)
  writeFileSync(file, body)
  withBytes(t, FLOOR, 4_000_000)
  const get = await serveThreads(t, { name: "blanks", serverId: "test", capturedAt: 0, agents: [agent("%19", file)] })
  const route = "/api/thread?session=blanks&p=%2519&scope=branch"
  let page = await get<ThreadPayload>(route)
  const seen: string[] = page.events.map((event) => event.summary.split(" ")[1])
  let ended = false
  for (let click = 0; click < 32; click += 1) {
    if (page.events.length === 0) {
      const explained = page.hasEarlier === true || page.unreadableEarlier === true
      assert.equal(explained, true, `an empty page after ${click} clicks must point down or say why (${page.hasEarlier})`)
    }
    if (page.earlier === null) {
      ended = true
      break
    }
    page = await get<ThreadPayload>(`${route}&before=${encodeURIComponent(String(page.earlier))}`)
    seen.push(...page.events.map((event) => event.summary.split(" ")[1]))
  }
  assert.equal(ended, true, "the walk reaches a terminal answer")
  assert.deepEqual(seen.slice(0, 2), ["e", "f"], "the rows above the run are shown first")
  assert.deepEqual(seen.slice(-2), ["a", "b"], "and the rows behind the run stay reachable")
})

test("a short run of blank records still pages back one window at a time", async (t) => {
  // The control for the test above: 80 blank records are two windows of blanks, well inside the
  // attempt bound, and the walk must not turn that into a down-page or a lost row.
  const file = join(dir, "short-blank-run.jsonl")
  const body = record("a", null, 1) + (" ".repeat(99) + "\n").repeat(80) + record("c", null, 1) + record("d", "c", 1)
  writeFileSync(file, body)
  withBytes(t, FLOOR, 4_000_000)
  const get = await serveThreads(t, { name: "shortblanks", serverId: "test", capturedAt: 0, agents: [agent("%20", file)] })
  const route = "/api/thread?session=shortblanks&p=%2520&scope=branch"
  const page = await get<ThreadPayload>(route)
  assert.deepEqual(page.events.map((event) => event.summary.split(" ")[1]), ["c", "d"])
  const back = await get<ThreadPayload>(`${route}&before=${encodeURIComponent(String(page.earlier))}`)
  assert.deepEqual(back.events.map((event) => event.summary.split(" ")[1]), ["a"], "one click reaches the record behind the blanks")
})

test("a second unreadable record behind a terminated one is counted, not read as the first still growing", async (t) => {
  // Review 6142345901: the mark was booked while the record was still unterminated, so `mark - 1` was
  // payload for ever and every later record read as "the same record is still growing". The terminator
  // can arrive after the booking, exactly at the mark, and then the evidence is the byte AT the mark.
  const file = join(dir, "terminator-at-mark.jsonl")
  const payload = (bytes: number) =>
    '{"type":"message","id":"r' + bytes + '","parentId":null,"timestamp":1,"message":{"role":"user","timestamp":1,"content":[{"type":"text","text":"' + "x".repeat(bytes) + '"}]}}'
  writeFileSync(file, record("a", null, 1) + payload(68 * 1024 * 1024))
  withBytes(t, FLOOR, 4_000_000)
  const get = await serveThreads(t, { name: "term", serverId: "test", capturedAt: 0, agents: [agent("%9", file)] })
  const counted = transcriptStats().skipped
  const booked = (): number => transcriptStats().skipped.records - counted.records

  const first = statSync(file).size
  walkBoundary(file, first, 8)
  assert.equal(booked(), 1, "the unterminated record is booked once")

  appendFileSync(file, "\n")
  walkBoundary(file, statSync(file).size, 8)
  assert.equal(booked(), 1, "the terminator landing at the mark is not a second record")

  appendFileSync(file, payload(66 * 1024 * 1024))
  const third = statSync(file).size
  walkBoundary(file, third, 8)
  walkBoundary(file, third, 8)
  assert.equal(booked(), 2, "the record written after the terminator is counted")

  assert.equal(skipStatsFor(file).records, 2, "the page reads two records for that file")
  const page = await get<ThreadPayload>("/api/thread?session=term&p=%259&scope=branch")
  assert.equal(page.skipped?.records, 2, "and the page agrees with the counter")
  assert.equal(transcriptStats().skipped.records - counted.records, 2, "health agrees with the page")
})

test("a blind gap spanning two unreadable records is counted once, with the floor for its length", async (t) => {
  // Review 6142429474: the tail books ONE blind skip for the whole gap, because a record whose start is
  // more than the scan cap behind the window has no boundary to count. Two terminated, unreadable
  // records therefore read as one record. The number is asserted here as the floor it is, and the
  // payload says so, instead of a comment claiming exactness the code cannot deliver.
  const file = join(dir, "blind-gap.jsonl")
  const payload = (bytes: number) =>
    '{"type":"message","id":"g' + bytes + '","parentId":null,"timestamp":1,"message":{"role":"user","timestamp":1,"content":[{"type":"text","text":"' + "x".repeat(bytes) + '"}]}}'
  writeFileSync(file, record("a", null, 1) + payload(65 * 1024 * 1024))
  withBytes(t, FLOOR, 4_000_000)
  const counted = transcriptStats().skipped
  const first = parseSessionFile(file)
  assert.equal(first?.skipped, undefined, "an unterminated record is not booked yet")
  assert.equal(transcriptStats().skipped.records, counted.records, "and the process count agrees")
  // One write: the terminator, the second record, the second terminator. No read in between.
  appendFileSync(file, "\n" + payload(65 * 1024 * 1024) + "\n")
  const second = parseSessionFile(file)
  assert.equal(transcriptStats().skipped.records - counted.records, 1, "the gap is one record, not two")
  assert.equal(transcriptStats().skipped.bytes - counted.bytes, 64 * 1024 * 1024 + 1, "and its length is the floor")
  assert.equal(second?.skipped?.start, UNREADABLE, "the read names the gap it could not measure")
  assert.deepEqual(skipStatsFor(file), { records: 1, bytes: 67_108_865, partial: true }, "one record for the whole gap, floor for its length")
  assert.equal(skipIsFloor(file), true, "and says the number is a floor")
  // The payload carries the flag, so a client never has to infer a floor from a comment.
  const get = await serveThreads(t, { name: "blind", serverId: "test", capturedAt: 0, agents: [agent("%7", file)] })
  const page = await get<ThreadPayload>("/api/thread?session=blind&p=%257&scope=branch")
  assert.equal(page.skipped?.records, 1, "the page reports the one booked record")
  assert.equal(page.skipped?.partial, true, "and marks it as a lower bound")
  assert.equal(skipIsFloor(file), true, "the helper, the page and health agree")
  const health = await get<{ cache: { skipped: { records: number; bytes: number; partial?: boolean } } }>("/api/health")
  assert.equal(health.cache.skipped.partial, true, "health reports the floor as a floor, not as a count")
  assert.equal(health.cache.skipped.records >= 1, true, "and counts at least the gap it booked")
})

test("a located unreadable record is counted, not floored", (t) => {
  // The counterpart: when the reader reaches the boundary, the count is a count and the flag is off.
  const file = join(dir, "located.jsonl")
  writeFileSync(file, record("a", null, 1) + sized("b", "a", 2, 7000) + record("c", "a", 3))
  withBytes(t, FLOOR, 4_000_000)
  const counted = transcriptStats().skipped
  parseSessionFile(file)
  assert.equal(transcriptStats().skipped.records - counted.records, 1, "the oversized record is counted once")
  assert.equal(skipStatsFor(file).partial, false, "a located skip is a count, not a floor")
  assert.equal(skipIsFloor(file), false, "and the helper agrees with the payload field")
})

test("a terminator and the next record arriving in one poll are still two records", (t) => {
  // Review 6142345901, the case a lone terminator hides: when the terminator and the next record are
  // appended between two reports, the byte before the mark is payload at the moment of the report and
  // the evidence is the byte AT the mark. Without that byte the second record was never counted.
  const file = join(dir, "terminator-and-next.jsonl")
  const payload = (bytes: number) =>
    '{"type":"message","id":"q' + bytes + '","parentId":null,"timestamp":1,"message":{"role":"user","timestamp":1,"content":[{"type":"text","text":"' + "x".repeat(bytes) + '"}]}}'
  writeFileSync(file, record("a", null, 1) + payload(68 * 1024 * 1024))
  withBytes(t, FLOOR, 4_000_000)
  const counted = transcriptStats().skipped
  walkBoundary(file, statSync(file).size, 8)
  assert.equal(transcriptStats().skipped.records - counted.records, 1, "the unterminated record is booked")
  appendFileSync(file, "\n" + payload(66 * 1024 * 1024))
  const grown = statSync(file).size
  walkBoundary(file, grown, 8)
  walkBoundary(file, grown, 8)
  assert.equal(transcriptStats().skipped.records - counted.records, 2, "the record behind the terminator is counted")
})

test("a terminator that lands exactly at the mark advances the mark and counts nothing", (t) => {
  // The mark must move when only the terminator arrived, or the next report is asked the same
  // question and gets the same answer for ever.
  const file = join(dir, "lone-terminator.jsonl")
  const payload = (bytes: number) =>
    '{"type":"message","id":"r' + bytes + '","parentId":null,"timestamp":1,"message":{"role":"user","timestamp":1,"content":[{"type":"text","text":"' + "x".repeat(bytes) + '"}]}}'
  writeFileSync(file, record("a", null, 1) + payload(68 * 1024 * 1024))
  withBytes(t, FLOOR, 4_000_000)
  const counted = transcriptStats().skipped
  walkBoundary(file, statSync(file).size, 8)
  const afterFirst = transcriptStats().skipped
  assert.equal(afterFirst.records - counted.records, 1)
  appendFileSync(file, "\n")
  const terminated = statSync(file).size
  walkBoundary(file, terminated, 8)
  walkBoundary(file, terminated, 8)
  assert.deepEqual(transcriptStats().skipped, afterFirst, "the lone terminator counts nothing, twice over")
  // The advance is observable in the work it removes: after it the byte before the mark is the
  // terminator, so one probe answers the next report. Without the advance the same mark is examined
  // twice for every record that follows.
  const real = (path: string, position: number): number => {
    const fd = openSync(path, "r")
    try {
      const one = Buffer.allocUnsafe(1)
      return readSync(fd, one, 0, 1, position) === 1 ? one[0] : -1
    } finally {
      closeSync(fd)
    }
  }
  let probes = 0
  setByteProbe((path, position) => {
    probes += 1
    return real(path, position)
  })
  t.after(() => setByteProbe(null))
  appendFileSync(file, payload(66 * 1024 * 1024))
  walkBoundary(file, statSync(file).size, 8)
  assert.equal(probes, 1, `the advanced mark answers the next report with one probe, took ${probes}`)
  assert.equal(transcriptStats().skipped.records - counted.records, 2, "the next record is still counted")
})

test("a probe that cannot read leaves the count where it was and marks the account a floor", (t) => {
  // A failed read is not evidence either way. `byteAt` answering `NO_BYTE` used to count the record,
  // which asserted a continuation nobody had seen (XTRM-1225 round 11, item 2). It now counts nothing
  // and marks the file's account a floor, so `records` stays a bound instead of an inflation.
  const file = join(dir, "probe-failure.jsonl")
  const payload = (bytes: number) =>
    '{"type":"message","id":"p' + bytes + '","parentId":null,"timestamp":1,"message":{"role":"user","timestamp":1,"content":[{"type":"text","text":"' + "x".repeat(bytes) + '"}]}}'
  writeFileSync(file, record("a", null, 1) + payload(68 * 1024 * 1024))
  withBytes(t, FLOOR, 4_000_000)
  const counted = transcriptStats().skipped
  walkBoundary(file, statSync(file).size, 8)
  assert.equal(transcriptStats().skipped.records - counted.records, 1, "the first record is booked with a working probe")

  const warnings: string[] = []
  const original = console.warn
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")) }
  t.after(() => { console.warn = original; setByteProbe(null) })
  setByteProbe(() => NO_BYTE)

  appendFileSync(file, "x".repeat(1024 * 1024))
  const grown = statSync(file).size
  walkBoundary(file, grown, 8)
  assert.equal(transcriptStats().skipped.records - counted.records, 1, "an unreadable probe neither counts the record nor passes it over in silence")
  assert.equal(transcriptStats().skipped.partial, true, "the account becomes a floor instead of a count")
  assert.equal(skipStatsFor(file).partial, true, "and the file's own account says so")
  walkBoundary(file, grown, 8)
  assert.equal(transcriptStats().skipped.records - counted.records, 1, "and does not count it again")
  const probed = warnings.filter((line) => line.includes("could not read the byte"))
  assert.equal(probed.length, 1, `one warning for one unknowable record, got ${JSON.stringify(warnings)}`)
})

test("a file shrunk in place forgets what it lost", (t) => {
  // An in-place truncate keeps the inode, so `dev:ino` cannot see it. The watermarks used to survive a
  // file that no longer holds those bytes, and a clean transcript kept reporting a skip forever
  // (XTRM-1225 round 11, item 1). Growth must still be accounted, not forgotten.
  const file = join(dir, "shrunk-in-place.jsonl")
  const before = record("small", null, 1) + sized("lost", "small", 2, 20_133)
  writeFileSync(file, before)
  withBytes(t, FLOOR, 4_000_000)
  const base = transcriptStats().skipped
  parseSessionFile(file)
  assert.equal(skipStatsFor(file).records, 1, "the 20 KB record is counted against the 4 KB window")
  assert.equal(transcriptStats().skipped.records - base.records, 1, "and health carried it before the reset")
  truncateSync(file, 0)
  appendFileSync(file, record("small", null, 1) + record("again", "small", 2))
  assert.ok(statSync(file).size < before.length, "same inode, fewer bytes")
  parseSessionFile(file)
  assert.equal(skipStatsFor(file).records, 0, "a file that no longer holds the bytes stops reporting them")
  assert.equal(transcriptStats().skipped.records - base.records, 0, "and health drops it with the page")
  assert.equal(skipStatsFor(file).partial, false, "and its account is a count again, not a floor")
  appendFileSync(file, sized("grown", "again", 3, 20_133))
  parseSessionFile(file)
  assert.equal(skipStatsFor(file).records, 1, "growth is accounted after the reset")
  parseSessionFile(file)
  assert.equal(skipStatsFor(file).records, 1, "and a second read does not count it twice")
})

test("a clean replacement at the same path forgets its skips", (t) => {
  // Reviewer 2's shape: `dropTranscript` removed the chunk, so the reset that lived inside `chunk &&`
  // never ran and a clean file kept reporting the record its predecessor held (XTRM-1225 round 12).
  const file = join(dir, "replaced-after-drop.jsonl")
  writeFileSync(file, record("a", null, 1) + sized("gone", "a", 2, 20_133))
  withBytes(t, FLOOR, 4_000_000)
  const base = transcriptStats().skipped
  parseSessionFile(file)
  assert.equal(skipStatsFor(file).records, 1, "the predecessor's oversized record is counted")
  assert.equal(transcriptStats().skipped.records - base.records, 1, "and health counted it, so the reset has something to remove")
  const replacement = join(dir, "replacement.jsonl")
  writeFileSync(replacement, record("a", null, 1) + record("b", "a", 2))
  dropTranscript(file)
  renameSync(replacement, file)
  parseSessionFile(file)
  assert.deepEqual(skipStatsFor(file), { records: 0, bytes: 0, partial: false }, "the page forgets a file it no longer has")
  assert.equal(transcriptStats().skipped.records - base.records, 0, "and health forgets with it")
  assert.equal(transcriptStats().skipped.bytes - base.bytes, 0, "byte total too")
})

test("rotation at the same path resets without a retained chunk", (t) => {
  const file = join(dir, "rotated-no-chunk.jsonl")
  writeFileSync(file, record("a", null, 1) + sized("gone", "a", 2, 20_133))
  withBytes(t, FLOOR, 4_000_000)
  const base = transcriptStats().skipped
  parseSessionFile(file)
  assert.equal(skipStatsFor(file).records, 1, "booked before the rotation")
  assert.equal(transcriptStats().skipped.records - base.records, 1, "and health counted it too")
  for (const key of retainedKeys("").filter((entry) => entry.includes(file))) forget(key)
  const next = join(dir, "rotated-next.jsonl")
  writeFileSync(next, record("a", null, 1) + record("b", "a", 2))
  renameSync(next, file)
  parseSessionFile(file)
  assert.deepEqual(skipStatsFor(file), { records: 0, bytes: 0, partial: false }, "a new inode is a new account")
  assert.equal(transcriptStats().skipped.records - base.records, 0, "and the total follows the account")
})

test("a floor-only account still notices a truncate", (t) => {
  // The unreadable path returns before the old `max(from, end)` write, so an account that held only a
  // floor had `size: 0` and the shrink guard could never fire for exactly the files that need it
  // (XTRM-1225 round 13, defect 1). The fixture keeps the first 512 bytes byte-identical across the
  // truncate — a floor books no stamps — so the recorded size is the only signal that can answer.
  const file = join(dir, "floor-then-truncate.jsonl")
  const prefix = record("a", null, 1) + record("b", "a", 2) + record("c", "b", 3) + record("d", "c", 4)
  writeFileSync(file, prefix + "x".repeat(68 * 1024 * 1024))
  withBytes(t, FLOOR, 4_000_000)
  const base = transcriptStats().skipped
  walkBoundary(file, statSync(file).size, 8)
  const booked = skipStatsFor(file)
  assert.equal(booked.records, 1, "the floor is booked")
  assert.equal(booked.partial, true, "and says it is a floor")
  assert.equal(transcriptStats().skipped.records - base.records, booked.records, "health counted it once")
  truncateSync(file, Buffer.byteLength(prefix) + 40)
  appendFileSync(file, "\n" + record("e", "d", 5) + record("f", "e", 6))
  assert.equal(statSync(file).size, Buffer.byteLength(prefix) + 41 + Buffer.byteLength(record("e", "d", 5) + record("f", "e", 6)), "shorter than the account, same head")
  parseSessionFile(file)
  assert.deepEqual(skipStatsFor(file), { records: 0, bytes: 0, partial: false }, "a floor-only account forgets a truncate")
  assert.equal(transcriptStats().skipped.records - base.records, 0, "and health forgets it too")
})

test("a truncate that regrows past the booked offset is still noticed", (t) => {
  // The size branch compares a file size against an offset, so a rewrite that ends up longer than the
  // booked offset looked like growth and nothing reset (XTRM-1225 round 13, defect 2). This fixture
  // keeps the file's first 512 bytes identical and grows past the recorded size, so the stamp at the
  // booked start is the only signal left.
  const file = join(dir, "regrown-past-offset.jsonl")
  let prefix = ""
  while (Buffer.byteLength(prefix) < 2_000) prefix += record(`p${Buffer.byteLength(prefix)}`, null, 1)
  writeFileSync(file, prefix + sized("gone", null, 2, 20_133))
  withBytes(t, FLOOR, 4_000_000)
  const base = transcriptStats().skipped
  parseSessionFile(file)
  assert.equal(skipStatsFor(file).records, 1, "booked against the 4 KB window")
  const bookedStart = Buffer.byteLength(prefix)
  truncateSync(file, 0)
  let body = prefix
  while (Buffer.byteLength(body) < bookedStart + 40_000) body += record(`f${Buffer.byteLength(body)}`, null, 3)
  writeFileSync(file, body)
  assert.ok(statSync(file).size > bookedStart + 20_133, "the replacement is longer than the account's recorded size")
  assert.equal(statSync(file).size > 512 && Buffer.from(body).subarray(0, 512).equals(Buffer.from(prefix).subarray(0, 512)), true, "and its head is byte-identical")
  parseSessionFile(file)
  assert.deepEqual(skipStatsFor(file), { records: 0, bytes: 0, partial: false }, "the account does not survive a rewrite")
  assert.equal(transcriptStats().skipped.records - base.records, 0, "and health does not keep it either")
})

test("a rewrite that keeps the size and the offsets still resets on its first bytes", (t) => {
  // Same path, same inode, same length, no stamps to check (a floor books none): the head hash is the
  // only signal, and deleting it must fail this test (XTRM-1225 round 13).
  const file = join(dir, "rewritten-same-size.jsonl")
  const total = 68 * 1024 * 1024
  const prefixA = record("a", null, 1) + record("b", "a", 2) + record("c", "b", 3) + record("d", "c", 4)
  writeFileSync(file, prefixA + "x".repeat(total - Buffer.byteLength(prefixA)))
  withBytes(t, FLOOR, 4_000_000)
  const base = transcriptStats().skipped
  walkBoundary(file, statSync(file).size, 8)
  assert.equal(skipStatsFor(file).records, 1, "booked against the 4 KB window")
  const prefixB = record("p", null, 9) + record("q", "p", 10) + record("r", "q", 11) + record("s", "r", 12)
  const body = prefixB + "y".repeat(total - Buffer.byteLength(prefixB))
  assert.equal(Buffer.byteLength(body), total, "the rewrite is exactly as long")
  writeFileSync(file, body)
  parseSessionFile(file)
  assert.deepEqual(skipStatsFor(file), { records: 0, bytes: 0, partial: false }, "same size is not the same file")
  assert.equal(transcriptStats().skipped.records - base.records, 0, "and health follows it")
})

test("a rotation to a larger file resets on the new inode alone", (t) => {
  // The replacement repeats the predecessor's first records byte for byte and is longer than the booked
  // size, so neither the head hash nor the size nor the stamps can tell the files apart: `dev:ino` is
  // the only signal, and deleting it must fail this test (XTRM-1225 round 13, finding 3).
  const file = join(dir, "rotated-larger.jsonl")
  const prefix = record("a", null, 1) + sized("gone", "a", 2, 20_133)
  writeFileSync(file, prefix)
  withBytes(t, FLOOR, 4_000_000)
  const base = transcriptStats().skipped
  parseSessionFile(file)
  assert.equal(skipStatsFor(file).records, 1, "booked before the rotation")
  const next = join(dir, "rotated-larger-next.jsonl")
  let body = prefix
  while (Buffer.byteLength(body) < 60_000) body += record(`g${Buffer.byteLength(body)}`, "a", 3)
  writeFileSync(next, body)
  renameSync(next, file)
  assert.ok(statSync(file).size > 20_133, "the new file is larger than the old one")
  parseSessionFile(file)
  assert.deepEqual(skipStatsFor(file), { records: 0, bytes: 0, partial: false }, "a new inode is a new account")
  assert.equal(transcriptStats().skipped.records - base.records, 0, "and the total follows it")
})

test("the page and /api/health never disagree after a reset", (t) => {
  // specnest's divergence probe: the page forgot a shrunk file while the module counters kept it.
  const file = join(dir, "agree-after-reset.jsonl")
  writeFileSync(file, record("a", null, 1) + sized("gone", "a", 2, 20_133))
  withBytes(t, FLOOR, 4_000_000)
  const base = transcriptStats().skipped
  parseSessionFile(file)
  const booked = skipStatsFor(file)
  assert.deepEqual(booked, { records: 1, bytes: 20_133, partial: false }, "the page books the record")
  assert.deepEqual(
    { records: transcriptStats().skipped.records - base.records, bytes: transcriptStats().skipped.bytes - base.bytes },
    { records: booked.records, bytes: booked.bytes },
    "and health counts the same record, not a second one",
  )
  truncateSync(file, 0)
  appendFileSync(file, record("a", null, 1) + record("b", "a", 2))
  parseSessionFile(file)
  assert.deepEqual(skipStatsFor(file), { records: 0, bytes: 0, partial: false }, "the page forgets the shrunk file")
  assert.equal(transcriptStats().skipped.records - base.records, 0, "and health forgets it in the same instant")
  assert.equal(transcriptStats().skipped.bytes - base.bytes, 0, "byte total too")
})
