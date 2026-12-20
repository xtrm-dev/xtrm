import assert from "node:assert/strict"
import test from "node:test"
import {
  GH_RATE_LIMIT_PAUSE_MS,
  PICKER_FAILURE_BACKOFF_MS,
  REPO_PULLS_TTL_MS,
  TERMINAL_PR_TTL_MS,
  branchPulls,
  githubPausedUntil,
  livePrState,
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

test("branchPulls answers every branch of a repo from one shared list read, cached and failure-backed-off (XTRM-1365)", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] })
  let calls = 0
  let failing = false
  overridePickerRun(async (file, args) => {
    assert.equal(file, "gh")
    assert.ok(args.includes("repos/owner/repo/pulls") && args.includes("state=all"))
    assert.ok(!args.some((a) => a.startsWith("head=")), "no per-branch query")
    calls += 1
    if (failing) throw new Error("gh unavailable")
    return JSON.stringify([
      { number: 10, head: { ref: "xt/x", repo: { full_name: "owner/repo" } } },
      { number: 11, head: { ref: "xt/y", repo: { full_name: "Owner/Repo" } } },
    ])
  })
  try {
    assert.deepEqual(
      await Promise.all([branchPulls("owner/repo", "xt/x"), branchPulls("owner/repo", "xt/y"), branchPulls("owner/repo", "xt/z")]),
      [[10], [11], []],
    )
    assert.equal(calls, 1, "three branches, one list read")
    t.mock.timers.tick(REPO_PULLS_TTL_MS - 1)
    await branchPulls("owner/repo", "xt/x")
    assert.equal(calls, 1, "shared inside the refresh interval")

    t.mock.timers.tick(2)
    failing = true
    const settled = await Promise.allSettled([branchPulls("owner/repo", "xt/x"), branchPulls("owner/repo", "xt/y")])
    assert.ok(settled.every((r) => r.status === "rejected"))
    await assert.rejects(branchPulls("owner/repo", "xt/x"), /gh unavailable/)
    assert.equal(calls, 2, "failed list load spawned once and is remembered")
    t.mock.timers.tick(PICKER_FAILURE_BACKOFF_MS + 1)
    failing = false
    assert.deepEqual(await branchPulls("owner/repo", "xt/x"), [10])
    assert.equal(calls, 3, "retried after the backoff window")
  } finally {
    t.mock.timers.reset()
    overridePickerRun(null)
  }
})

test("a GitHub rate limit pauses every gh read until the pause ends (XTRM-1365)", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] })
  let calls = 0
  let limited = true
  overridePickerRun(async (file) => {
    assert.equal(file, "gh")
    calls += 1
    if (limited) throw Object.assign(new Error("Command failed: gh api"), { stderr: "gh: API rate limit exceeded for user ID 1. (HTTP 403)" })
    return JSON.stringify([{ number: 3, state: "open", draft: false, html_url: "https://github.com/owner/repo/pull/3", head: { ref: "xt/x", repo: { full_name: "owner/repo" } } }])
  })
  try {
    await assert.rejects(branchPulls("owner/repo", "xt/x"))
    assert.equal(calls, 1)
    assert.ok(githubPausedUntil() > Date.now())
    // Other keys, other routes: no spawn while paused.
    assert.equal(await livePrState("owner/repo", 1), null)
    await assert.rejects(pullActivity("owner/repo", 2), /paused/)
    assert.equal(calls, 1, "no gh process while GitHub is rate limited")
    t.mock.timers.tick(GH_RATE_LIMIT_PAUSE_MS + 1)
    limited = false
    assert.equal((await livePrState("owner/repo", 3))?.state, "open")
    assert.equal(calls, 2, "answered by the shared list read")
    assert.equal(githubPausedUntil(), 0)
  } finally {
    t.mock.timers.reset()
    overridePickerRun(null)
  }
})

test("livePrState is answered from the shared repo list; only a PR outside it costs a pr view (XTRM-1365)", async () => {
  const calls: string[] = []
  overridePickerRun(async (file, args) => {
    assert.equal(file, "gh")
    calls.push(args[0] === "pr" ? `view ${args[2]}` : "list")
    if (args[0] === "pr") return JSON.stringify({ state: "CLOSED", isDraft: false, url: "https://github.com/owner/repo/pull/9" })
    return JSON.stringify([
      { number: 1, state: "open", draft: true, html_url: "https://github.com/owner/repo/pull/1", head: { ref: "a", repo: { full_name: "owner/repo" } } },
      { number: 2, state: "closed", merged_at: "2026-12-20T00:00:00Z", html_url: "https://github.com/owner/repo/pull/2", head: { ref: "b", repo: null } },
    ])
  })
  try {
    const [one, two, nine] = await Promise.all([livePrState("owner/repo", 1), livePrState("owner/repo", 2), livePrState("owner/repo", 9)])
    assert.deepEqual(one, { state: "open", draft: true, url: "https://github.com/owner/repo/pull/1" })
    assert.equal(two?.state, "merged")
    assert.equal(nine?.state, "closed")
    assert.deepEqual(calls.sort(), ["list", "view 9"], "three PRs: one list read plus one view for the PR outside the list")
  } finally {
    overridePickerRun(null)
  }
})

test("eviction is least-recently-used: a list read every pass survives a flood of one-off keys (XTRM-1365)", async () => {
  let lists = 0
  overridePickerRun(async (file, args) => {
    if (file === "gh") { lists += 1; return "[]" }
    return envelope({ humanRef: args[2], title: "t", claim: null })
  })
  try {
    await branchPulls("owner/repo", "xt/x")
    for (let round = 0; round < 3; round += 1) {
      for (let i = 0; i < 300; i += 1) await issueByRef(`A-${round}-${i}`)
      await branchPulls("owner/repo", "xt/x") // read every pass: stays most recent
    }
    assert.equal(lists, 1, "900 one-off keys past the 512 bound did not evict the list read in between")
  } finally {
    overridePickerRun(null)
  }
})

test("merged and closed PRs are kept TERMINAL_PR_TTL_MS, open ones are read again after 60 s (XTRM-1365)", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] })
  const views = new Map<number, number>()
  const pulls = new Map<number, number>()
  overridePickerRun(async (file, args) => {
    assert.equal(file, "gh")
    if (args[0] === "pr") {
      const number = Number(args[2])
      views.set(number, (views.get(number) ?? 0) + 1)
      return JSON.stringify({ state: number === 1 ? "OPEN" : "MERGED", isDraft: false, url: `https://github.com/owner/repo/pull/${number}` })
    }
    const path = args.find((a) => a.startsWith("repos/"))!
    const match = /pulls\/(\d+)$/.exec(path)
    if (match) {
      const number = Number(match[1])
      pulls.set(number, (pulls.get(number) ?? 0) + 1)
      return JSON.stringify({ number, state: number === 1 ? "open" : "closed" })
    }
    return "[]"
  })
  try {
    for (const n of [1, 2]) { await livePrState("owner/repo", n); await pullActivity("owner/repo", n) }
    t.mock.timers.tick(61_000)
    for (const n of [1, 2]) { await livePrState("owner/repo", n); await pullActivity("owner/repo", n) }
    assert.deepEqual([views.get(1), views.get(2)], [2, 1])
    assert.deepEqual([pulls.get(1), pulls.get(2)], [2, 1])
    t.mock.timers.tick(TERMINAL_PR_TTL_MS)
    await livePrState("owner/repo", 2); await pullActivity("owner/repo", 2)
    assert.deepEqual([views.get(2), pulls.get(2)], [2, 2])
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
