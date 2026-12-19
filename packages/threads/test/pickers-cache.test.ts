import assert from "node:assert/strict"
import test from "node:test"
import {
  PICKER_FAILURE_BACKOFF_MS,
  branchPulls,
  issueByRef,
  issues,
  overridePickerRun,
  projects,
  pullActivity,
} from "../server/pickers.ts"

// XTRM-1349: single-flight per cache key (however long the load takes) + failure backoff, so the
// discovery/pane-watch/presence pollers cannot respawn a failing or slow sb/gh every tick.
// Date is mocked so TTL/backoff windows pass instantly while runner promises stay controllable.

const envelope = (data: unknown): string =>
  JSON.stringify({ schema: "substrate-cli/v1", ok: true, data })

test("a failing load spawns once, is remembered for the backoff window, then retries", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] })
  let listCalls = 0
  let failing = true
  overridePickerRun(async (file, args) => {
    assert.equal(file, "sb")
    if (args[0] === "project" && args[1] === "list") listCalls += 1
    if (failing) throw new Error("sb unavailable")
    return args[1] === "list"
      ? envelope([{ id: "prj_a", prefix: "A", name: "a" }])
      : envelope({ links: [] })
  })
  try {
    // Concurrent callers share the one failing load.
    const settled = await Promise.allSettled([projects(), projects(), projects()])
    assert.equal(listCalls, 1)
    assert.ok(settled.every((r) => r.status === "rejected"))
    // Sequential polls inside the backoff window do not respawn.
    await assert.rejects(projects(), /sb unavailable/)
    await assert.rejects(projects(), /sb unavailable/)
    assert.equal(listCalls, 1)
    t.mock.timers.tick(PICKER_FAILURE_BACKOFF_MS - 1)
    await assert.rejects(projects(), /sb unavailable/)
    assert.equal(listCalls, 1, "still backing off just before the window ends")
    // Past the window a fixed source is retried and picked up.
    t.mock.timers.tick(2)
    failing = false
    assert.deepEqual(await projects(), [{ id: "prj_a", prefix: "A", name: "a", gitRoots: [] }])
    assert.equal(listCalls, 2)
  } finally {
    t.mock.timers.reset()
    overridePickerRun(null)
  }
})

test("a load that outlives its TTL still single-flights until it settles", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] })
  let calls = 0
  let resolveRun: ((value: string) => void) | null = null
  overridePickerRun(async () => {
    calls += 1
    return await new Promise<string>((resolve) => { resolveRun = resolve })
  })
  try {
    const first = issues("prj_a") // success TTL is 30 s
    assert.equal(calls, 1)
    t.mock.timers.tick(31_000) // load still in flight, TTL already passed
    const second = issues("prj_a")
    const third = issues("prj_a")
    assert.equal(second, first)
    assert.equal(third, first)
    assert.equal(calls, 1, "no duplicate spawn while the first load is in flight")
    resolveRun!(envelope({ rows: [{ humanRef: "A-1", title: "t" }], hasMore: false }))
    const rows = await first
    assert.deepEqual(rows.map((r) => r.ref), ["A-1"])
    assert.equal(await second, rows)
    assert.equal(calls, 1)
  } finally {
    t.mock.timers.reset()
    overridePickerRun(null)
  }
})

test("a success is reused inside its TTL and reloaded after it", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] })
  let listCalls = 0
  let name = "first"
  overridePickerRun(async (_file, args) => {
    if (args[1] === "list") listCalls += 1
    return args[1] === "list"
      ? envelope([{ id: "prj_a", prefix: "A", name }])
      : envelope({ links: [] })
  })
  try {
    assert.equal((await projects())[0]!.name, "first")
    assert.equal((await projects())[0]!.name, "first")
    assert.equal(listCalls, 1)
    t.mock.timers.tick(59_999)
    assert.equal((await projects())[0]!.name, "first")
    assert.equal(listCalls, 1)
    t.mock.timers.tick(2)
    name = "second"
    assert.equal((await projects())[0]!.name, "second")
    assert.equal(listCalls, 2)
  } finally {
    t.mock.timers.reset()
    overridePickerRun(null)
  }
})

test("issueByRef is single-flight, cached, and failure-backed-off", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] })
  const shows = new Map<string, number>()
  let failing = false
  overridePickerRun(async (file, args) => {
    assert.equal(file, "sb")
    const ref = args[2]!
    shows.set(ref, (shows.get(ref) ?? 0) + 1)
    if (failing) throw new Error("sb unavailable")
    return envelope({ humanRef: ref, title: `title ${ref}`, claim: null })
  })
  try {
    const [a, b] = await Promise.all([issueByRef("XTRM-1"), issueByRef("XTRM-1")])
    assert.equal(a.ref, "XTRM-1")
    assert.deepEqual(b, a)
    assert.equal(await issueByRef("XTRM-1"), a)
    assert.equal(shows.get("XTRM-1"), 1)
    await issueByRef("XTRM-2")
    assert.equal(shows.get("XTRM-2"), 1)

    failing = true
    const settled = await Promise.allSettled([issueByRef("XTRM-3"), issueByRef("XTRM-3"), issueByRef("XTRM-3")])
    assert.ok(settled.every((r) => r.status === "rejected"))
    await assert.rejects(issueByRef("XTRM-3"), /sb unavailable/)
    assert.equal(shows.get("XTRM-3"), 1, "failure remembered, no respawn per poll")
    t.mock.timers.tick(PICKER_FAILURE_BACKOFF_MS + 1)
    failing = false
    assert.equal((await issueByRef("XTRM-3")).title, "title XTRM-3")
    assert.equal(shows.get("XTRM-3"), 2, "retried once the backoff window passed")
  } finally {
    t.mock.timers.reset()
    overridePickerRun(null)
  }
})

test("pullActivity coalesces its gh reads, caches success, and backs off failure", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] })
  const repo = "owner/repo"
  let pullCalls = 0
  let total = 0
  let failing = false
  overridePickerRun(async (file, args) => {
    assert.equal(file, "gh")
    total += 1
    const path = args.find((a) => a.startsWith("repos/"))!
    if (new RegExp(`^repos/${repo}/pulls/\\d+$`).test(path)) {
      pullCalls += 1
      if (failing) throw new Error("gh unavailable")
      return JSON.stringify({ number: Number(path.split("/").at(-1)) })
    }
    return "[]"
  })
  try {
    const [a, b] = await Promise.all([pullActivity(repo, 7), pullActivity(repo, 7)])
    assert.deepEqual(b, a)
    assert.equal(pullCalls, 1)
    assert.equal(total, 3, "one pull read + reviews + timeline, shared by both callers")
    assert.equal(await pullActivity(repo, 7), a)
    assert.equal(total, 3)
    t.mock.timers.tick(30_001) // success TTL
    await pullActivity(repo, 7)
    assert.equal(pullCalls, 2)

    failing = true
    const settled = await Promise.allSettled([pullActivity(repo, 8), pullActivity(repo, 8)])
    assert.ok(settled.every((r) => r.status === "rejected"))
    await assert.rejects(pullActivity(repo, 8), /gh unavailable/)
    assert.equal(pullCalls, 3, "the failed #8 load spawned once (pullCalls 2 -> 3) and is remembered")
    t.mock.timers.tick(PICKER_FAILURE_BACKOFF_MS + 1)
    failing = false
    await pullActivity(repo, 8)
    assert.equal(pullCalls, 4, "retried after the backoff window")
  } finally {
    t.mock.timers.reset()
    overridePickerRun(null)
  }
})

test("branchPulls is cached on success and failure-backed-off", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] })
  let calls = 0
  let failing = false
  overridePickerRun(async (file, args) => {
    assert.equal(file, "gh")
    assert.ok(args.some((a) => a.startsWith("head=owner:")))
    calls += 1
    if (failing) throw new Error("gh unavailable")
    return JSON.stringify([{ number: 10, head: { ref: "xt/x", repo: { full_name: "owner/repo" } } }])
  })
  try {
    assert.deepEqual(await branchPulls("owner/repo", "xt/x"), [10])
    assert.deepEqual(await Promise.all([branchPulls("owner/repo", "xt/x"), branchPulls("owner/repo", "xt/x")]), [[10], [10]])
    assert.equal(calls, 1)

    failing = true
    const settled = await Promise.allSettled([branchPulls("owner/repo", "xt/y"), branchPulls("owner/repo", "xt/y")])
    assert.ok(settled.every((r) => r.status === "rejected"))
    await assert.rejects(branchPulls("owner/repo", "xt/y"), /gh unavailable/)
    assert.equal(calls, 2, "failed branch load spawned once and is remembered")
    t.mock.timers.tick(PICKER_FAILURE_BACKOFF_MS + 1)
    failing = false
    assert.deepEqual(await branchPulls("owner/repo", "xt/y"), [])
    assert.equal(calls, 3, "retried after the backoff window")
  } finally {
    t.mock.timers.reset()
    overridePickerRun(null)
  }
})

test("swapping the runner clears remembered failures (overridePickerRun seam)", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] })
  overridePickerRun(async () => { throw new Error("sb unavailable") })
  try {
    await assert.rejects(projects(), /sb unavailable/)
    // A new override installs a fresh cache, so a swapped-in healthy runner is used at once.
    overridePickerRun(async (_file, args) =>
      args[1] === "list" ? envelope([{ id: "prj_a", prefix: "A", name: "a" }]) : envelope({ links: [] }))
    assert.deepEqual(await projects(), [{ id: "prj_a", prefix: "A", name: "a", gitRoots: [] }])
  } finally {
    t.mock.timers.reset()
    overridePickerRun(null)
  }
})
