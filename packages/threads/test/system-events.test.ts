import assert from "node:assert/strict"
import test from "node:test"
import { githubSystemEvents, journalSystemEvents, pinnedVerdict, attachSystemActivity, noteViewed, resetSystemActivity, VIEW_TTL_MS } from "../server/system-activity.ts"
import { GH_RATE_LIMIT_PAUSE_MS, overridePickerRun, type PullActivityWire } from "../server/pickers.ts"
import { externalSystemTimeline } from "../src/lib/system-events.ts"
import { specialistTimeline } from "../src/lib/specialist-events.ts"
import type { SpecialistEventRow } from "../src/shared/specialist-events.ts"
import type { ViewerAgent, ViewerEvent, ViewerSession } from "../src/shared/types.ts"

const repo = "owner/repo", number = 592
const old = "a".repeat(40), head = "b".repeat(40)
const iso = (sec: number) => new Date(1_800_000_000_000 + sec * 1000).toISOString()
const ms = (sec: number) => Date.parse(iso(sec))
const verdict = (value: string, commit: string, pr = number) => `## PR Review Verdict\n- Verdict: ${value}\n- PR / head reviewed: #${pr} @ ${commit}\n\n## Evidence\nother`
const deltaVerdict = (value: string, commit: string, pr = number) => `Review by pr-reviewer at 2026-12-16T10:00:00Z at head ${commit.slice(0, 12)}\n<!-- agent=specialist::pr-reviewer -->\n## PR Review Verdict (delta from ${commit.slice(0, 12)})\n- Verdict: ${value}\n- PR / head reviewed: #${pr} @ ${commit}\n\n## Evidence\nother`
const wire: PullActivityWire = {
  pull: { number, html_url: `https://github.com/${repo}/pull/${number}`, title: "Align messages", state: "closed", created_at: iso(1), updated_at: iso(50), merged_at: iso(40), closed_at: iso(40), user: { login: "author" }, merged_by: { login: "merger" }, base: { ref: "main" }, head: { sha: head } },
  reviews: [
    { id: 1, state: "APPROVED", submitted_at: iso(10), user: { login: "reviewer" }, commit_id: old, body: verdict("PASS", old) },
    { id: 2, state: "APPROVED", submitted_at: iso(20), user: { login: "another" }, commit_id: head, body: "PASS" },
    { id: 3, state: "APPROVED", submitted_at: iso(30), user: { login: "reviewer" }, commit_id: head, body: verdict("PASS", head) },
    { id: 4, state: "CHANGES_REQUESTED", submitted_at: iso(25), user: { login: "reviewer" }, commit_id: head, body: verdict("FAIL", head) },
    { id: 5, state: "APPROVED", submitted_at: null, commit_id: head, body: verdict("PASS", head) },
  ],
  timeline: [{ id: 6, event: "ready_for_review", created_at: iso(5), actor: { login: "author" } }, { id: 7, event: "closed", created_at: iso(40), actor: { login: "merger" } }],
}

test("PR opens, reviews and merges are separate authoritative facts with real actors and clocks", () => {
  const rows = githubSystemEvents(repo, number, wire)
  assert.equal(rows.length, 7)
  assert.equal(rows.find(row => row.kind === "pr.opened")?.at, ms(1))
  const merge = rows.find(row => row.kind === "pr.merged")!
  assert.equal(merge.at, ms(40)); assert.equal(merge.actor, "merger")
  assert.equal(rows.filter(row => row.kind === "pr.closed").length, 0)
  assert.equal(rows.find(row => row.id.endsWith(":review:1"))?.previousHead, true)
  assert.equal(rows.find(row => row.id.endsWith(":review:2"))?.kind, "review.approved")
  assert.equal(rows.find(row => row.id.endsWith(":review:3"))?.kind, "review.pass")
  assert.equal(rows.find(row => row.id.endsWith(":review:4"))?.kind, "review.fail")
  assert.equal(rows.some(row => row.at === ms(50)), false)
  assert.equal(rows.some(row => row.id.endsWith(":review:5")), false)
  assert.deepEqual(githubSystemEvents("another/repo", number, wire), [])
  assert.equal(new Set(rows.map(row => row.id)).size, rows.length)
})

test("PASS requires the published structured block to identify the reviewed PR and exact commit", () => {
  assert.equal(pinnedVerdict(verdict("PASS", head), number, head), "PASS")
  assert.equal(pinnedVerdict(verdict("PASS", old), number, head), null)
  assert.equal(pinnedVerdict(verdict("PASS", head, 12), number, head), null)
  assert.equal(pinnedVerdict("## Discussion\n- Verdict: PASS", number, head), null)
  assert.equal(pinnedVerdict(verdict("PASS", head), number, null), null)
  assert.equal(pinnedVerdict(deltaVerdict("PASS", head), number, head), "PASS")
  assert.equal(pinnedVerdict(deltaVerdict("PASS", head), number, old), null)
})

const agent = (id: string, overrides: Partial<ViewerAgent> = {}) => ({ id, paneId: id, name: id, holder: id, specialists: [], ...overrides }) as ViewerAgent
const event = (id: string, second: number) => ({ id: `${id}:${second}`, agentId: id, at: ms(second), onBranch: true }) as ViewerEvent
const journal = (id: string, participantId: string, activationId: string | null = null) => ({ id, kind: "blocker", issueRef: "XTRM-1", createdAt: ms(10), participantId, activationId, summary: "missing input" })

test("journal events match holder or exact activation, never another specialist of the same role", () => {
  const a = agent("%1", { specialists: [{ id: "act:abc" }] as ViewerAgent["specialists"] })
  const rows = journalSystemEvents(a, [journal("a", "%1"), journal("b", "specialist::reviewer", "act:abc"), journal("c", "%1", "act:other"), journal("d", "%2")])
  assert.deepEqual(rows.map(row => row.id), ["substrate:a", "substrate:b"])
})

test("focused timeline deduplicates common facts and respects each pane's visible history", () => {
  const facts = githubSystemEvents(repo, number, wire)
  const a = agent("%1", { systemEvents: facts }), b = agent("%2", { systemEvents: facts })
  const earlier = event("%1", 15), second = event("%2", 0)
  const only = externalSystemTimeline([], [a], [earlier, second])
  assert.ok(only.length > 0 && only.every(item => item.agentId === "%1" && item.at >= earlier.at))
  const combined = externalSystemTimeline([], [a, b], [earlier, second])
  assert.equal(combined.length, facts.length)
  assert.deepEqual(combined.map(item => item.at), combined.map(item => item.at).sort((a, b) => a - b))
  assert.deepEqual(externalSystemTimeline([], [a], []), [])
})

test("actual specialist prose cannot disappear inside a lifecycle group", () => {
  const row = (id: string, verb: SpecialistEventRow["verb"], sec: number, body?: string): SpecialistEventRow => ({ id, activationId: "act:a", verb, specialist: "reviewer", dispatcher: "lead", paneId: "%1", work: "XTRM-1", at: ms(sec), body, waking: false })
  const items = specialistTimeline([], [row("a", "dispatched", 1), row("b", "asked", 2, "Please confirm"), row("c", "finished", 3), row("d", "resumed", 4)])
  assert.deepEqual(items.map(item => item.kind), ["specialist", "specialist", "specialist-group"])
  assert.equal(items[1]?.kind === "specialist" && items[1].row.body, "Please confirm")
})

test("background source reads keep one shared PR request and attach only associated agents", async () => {
  resetSystemActivity()
  let reads = 0
  overridePickerRun(async (file, args) => {
    assert.equal(file, "gh")
    const path = args.find(arg => arg.startsWith("repos/"))
    if (path === `repos/${repo}/pulls/${number}`) { reads++; return JSON.stringify(wire.pull) }
    if (path?.endsWith("/reviews")) return JSON.stringify(wire.reviews)
    if (path?.endsWith("/timeline")) return JSON.stringify(wire.timeline)
    throw new Error("unexpected call")
  })
  const issueNow: ViewerAgent["issueNow"] = { ref: "XTRM-1", title: "Work", state: "claim", pr: { repository: repo, number, draft: false, state: "open", url: null, verified: true } }
  const make = () => [{ serverId: "local", generation: "1", name: "s", agents: [agent("%1", { issueNow }), agent("%2", { issueNow }), agent("%3")] }] as ViewerSession[]
  try {
    const first = make()
    noteViewed(first[0]!, null)
    attachSystemActivity(first, [])
    assert.equal(first[0]!.agents[0]!.systemEvents, undefined)
    await new Promise(resolve => setImmediate(resolve))
    const next = make(); attachSystemActivity(next, [])
    assert.equal(reads, 1)
    assert.equal(next[0]!.agents[0]!.systemEvents?.length, 7)
    assert.equal(next[0]!.agents[1]!.systemEvents?.length, 7)
    assert.equal(next[0]!.agents[2]!.systemEvents, undefined)
  } finally { resetSystemActivity(); overridePickerRun(null) }
})

test("panes nobody views start no GitHub reads; one list read serves every on-screen branch (XTRM-1365)", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 20) })
  resetSystemActivity()
  const calls: string[] = []
  overridePickerRun(async (file, args) => {
    assert.equal(file, "gh")
    calls.push(args.find(arg => arg.startsWith("repos/")) ?? args.join(" "))
    return "[]"
  })
  const issueNow: ViewerAgent["issueNow"] = { ref: "XTRM-1", title: "Work", state: "claim", pr: { repository: repo, number, draft: false, state: "open", url: null, verified: true } }
  const branchAgent = (id: string) => agent(id, { githubRepo: repo, worktree: `/w/${id}`, branch: `xt/${id}` })
  const make = () => [
    { serverId: "local", generation: "1", name: "seen", agents: [branchAgent("%1"), branchAgent("%2"), branchAgent("%3"), agent("%4", { issueNow })] },
    { serverId: "local", generation: "1", name: "unseen", agents: [branchAgent("%5"), agent("%6", { issueNow })] },
  ] as ViewerSession[]
  const flush = () => new Promise(resolve => setImmediate(resolve))
  try {
    attachSystemActivity(make(), []); await flush()
    assert.deepEqual(calls, [], "no viewer: no gh call at all")

    const sessions = make()
    noteViewed(sessions[0]!, ["%1", "%2", "%3"]) // the three branch panes are on screen, %4 is not
    attachSystemActivity(sessions, []); await flush()
    assert.deepEqual(calls, [`repos/${repo}/pulls`], "three on-screen branches share one list read; %4 and the unseen session read nothing")
    for (let pass = 0; pass < 10; pass++) { attachSystemActivity(make(), []); await flush() }
    assert.equal(calls.length, 1, "repeated discovery passes inside the refresh interval spawn nothing")

    t.mock.timers.tick(VIEW_TTL_MS)
    attachSystemActivity(make(), []); await flush()
    assert.equal(calls.length, 1, "a view older than VIEW_TTL_MS no longer drives reads")
  } finally { t.mock.timers.reset(); resetSystemActivity(); overridePickerRun(null) }
})

test("a failing source backs off exponentially instead of retrying every refresh (XTRM-1365)", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 20) })
  resetSystemActivity()
  let calls = 0
  overridePickerRun(async () => { calls++; throw new Error("gh unavailable") })
  const make = () => [{ serverId: "local", generation: "1", name: "s", agents: [agent("%1", { githubRepo: repo, worktree: "/w/1", branch: "xt/one" })] }] as ViewerSession[]
  const flush = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)) }
  const pass = async () => { const sessions = make(); noteViewed(sessions[0]!, null); attachSystemActivity(sessions, []); await flush() }
  try {
    await pass(); assert.equal(calls, 1)
    // 60 s later: the picker failure backoff (45 s) has passed, but the activity backoff is now 120 s.
    t.mock.timers.tick(61_000); await pass(); assert.equal(calls, 1)
    t.mock.timers.tick(60_000); await pass(); assert.equal(calls, 2)
    t.mock.timers.tick(121_000); await pass(); assert.equal(calls, 2, "third wait is 240 s")
    t.mock.timers.tick(120_000); await pass(); assert.equal(calls, 3)
  } finally { t.mock.timers.reset(); resetSystemActivity(); overridePickerRun(null) }
})

test("a rate-limit pause starts nothing and is not counted as source failures; reads resume right after it (XTRM-1365)", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 20) })
  const warn = t.mock.method(console, "warn", () => undefined)
  const info = t.mock.method(console, "info", () => undefined)
  resetSystemActivity()
  let calls = 0
  overridePickerRun(async () => {
    calls++
    if (calls === 1) throw Object.assign(new Error("Command failed: gh api"), { stderr: "gh: API rate limit exceeded (HTTP 403)" })
    return "[]"
  })
  const make = () => [{ serverId: "local", generation: "1", name: "s", agents: [agent("%1", { githubRepo: repo, worktree: "/w/1", branch: "xt/one" })] }] as ViewerSession[]
  const flush = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)) }
  const pass = async () => { const sessions = make(); noteViewed(sessions[0]!, null); attachSystemActivity(sessions, []); await flush() }
  try {
    await pass()
    assert.equal(calls, 1)
    assert.equal(warn.mock.callCount(), 1, "the pause start is logged once")
    // A viewer keeps the pane on screen through the whole pause: one pass a minute.
    let elapsed = 0
    for (; elapsed + 60_000 < GH_RATE_LIMIT_PAUSE_MS; elapsed += 60_000) { t.mock.timers.tick(60_000); await pass() }
    assert.equal(calls, 1, "no gh process during the pause")
    // The pause counted as no failure: the one real failure waits 120 s, long passed, so the first
    // pass after the pause reads again instead of waiting up to 960 s.
    t.mock.timers.tick(GH_RATE_LIMIT_PAUSE_MS - elapsed + 1_000); await pass()
    assert.equal(calls, 2, "reads resume on the first pass after the pause")
    assert.equal(info.mock.calls.filter(call => String(call.arguments[0]).includes("resumed")).length, 1, "the resume is logged once")
  } finally { t.mock.timers.reset(); resetSystemActivity(); overridePickerRun(null) }
})

test("branch lookup accepts only the exact verified origin and head ref", async () => {
  const { branchPulls } = await import("../server/pickers.ts")
  overridePickerRun(async (file, args) => {
    assert.equal(file, "gh"); assert.ok(args.includes(`repos/${repo}/pulls`))
    return JSON.stringify([
      { number: 10, head: { ref: "xt/example", repo: { full_name: repo } } },
      { number: 11, head: { ref: "xt/example", repo: { full_name: "fork/repo" } } },
      { number: 12, head: { ref: "other", repo: { full_name: repo } } },
    ])
  })
  try { assert.deepEqual(await branchPulls(repo, "xt/example"), [10]) }
  finally { overridePickerRun(null) }
})

test("bounded activity reads fetch first and last pages without following links", async () => {
  const { pullActivity } = await import("../server/pickers.ts")
  const pages: string[] = []
  overridePickerRun(async (_, args) => {
    const path = args.find(arg => arg.startsWith("repos/"))!
    if (path === `repos/${repo}/pulls/${number}`) return JSON.stringify(wire.pull)
    pages.push(`${path}:${args.at(-1)}`)
    if (path.endsWith("/reviews") && args.at(-1) === "page=1") return `HTTP/2 200 OK\r\nLink: <https://api.github.com/ignored?page=8>; rel="last"\r\n\r\n${JSON.stringify([wire.reviews[0]])}`
    if (path.endsWith("/reviews") && args.at(-1) === "page=8") return JSON.stringify([wire.reviews[2]])
    return "[]"
  })
  try {
    const result = await pullActivity(repo, number)
    assert.equal(result.reviews.length, 2)
    assert.ok(pages.every(page => page.startsWith(`repos/${repo}/`)))
    assert.equal(pages.length, 3)
  } finally { overridePickerRun(null) }
})

test("a standalone compaction joins optional activity without duplicating a turn", async () => {
  const { channelTimeline } = await import("../src/lib/thread.ts")
  const compact = { id: "compact:1", agentId: "%1", agentName: "lead", kind: "compaction", at: ms(10), seq: 1, onBranch: true, role: null, summary: "context compacted" } as ViewerEvent
  const items = channelTimeline([compact], [])
  const projected = externalSystemTimeline(items, [agent("%1")], [compact])
  assert.equal(projected.length, 1)
  const item = projected[0]!
  assert.ok(item.kind === "system" && item.system.kind === "runtime.compaction" && item.system.secondary)
})
