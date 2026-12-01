import assert from "node:assert/strict"
import { appendFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"

import { carryCapturedAt, currentSnapshot, handleApi, resetDiscovery, seedDiscovery } from "../server/api.ts"
import { parseClaudeFile } from "../server/claude.ts"
import { cachedFiles, normalizeEvent, parseSessionFile, pruneFileCaches } from "../server/session.ts"
import { MAX_STEP_BACK } from "../server/transcripts.ts"
import { previousRange, retain, retainedKeys, forget, transcriptStats } from "../server/transcripts.ts"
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

test("an exhausted step-back closes the history instead of promising rows it cannot show", async (t) => {
  // MAX_STEP_BACK + 1 contiguous records, each larger than the window: no window can hold any of
  // them, so the walk runs out. The page then answers the end of the history; what must never
  // happen is an empty page that still says hasEarlier (XTRM-1225 seconder, finding 3).
  const blocked = Array.from({ length: MAX_STEP_BACK + 1 }, (_, index) => JSON.stringify({
    type: "message", id: `o${index}`, parentId: null, timestamp: 10 + index,
    message: { role: "user", timestamp: 10 + index, content: [{ type: "text", text: "y".repeat(6 * 1024) }] },
  }) + "\n").join("")
  const file = join(dir, "blocked.jsonl")
  writeFileSync(file, big("a", null, 1) + blocked + big("c", "a", 2) + big("d", "c", 3))
  withBytes(t, FLOOR, 400_000)
  seedDiscovery({ sessions: [{ name: "blocked", serverId: "test", capturedAt: 0, agents: [agent("%8", file)] }] })
  const server = createServer((req, res) => void handleApi(req, res))
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => {
    resetDiscovery()
    return new Promise<void>((resolve) => server.close(() => resolve()))
  })
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const route = "/api/thread?session=blocked&p=%258&scope=branch"
  const first = await (await fetch(origin + route)).json() as ThreadPayload
  assert.deepEqual(first.events.map((event) => event.summary.split(" ")[1]), ["c", "d"])
  assert.ok(first.hasEarlier)
  assert.ok(first.earlier !== null)
  const page = await (await fetch(`${origin}${route}&before=${first.earlier}&revision=${first.revision}`)).json() as ThreadPayload
  assert.equal(page.events.length, 0, "the walk found nothing readable")
  assert.equal(page.hasEarlier, false, "and it says so instead of promising rows")
  assert.equal(page.earlier, null)
})
