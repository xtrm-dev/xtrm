import assert from "node:assert/strict"
import test from "node:test"

// A short refresh window so the sticky check can wait for the next snapshot.
process.env.THREADS_ISSUE_PRESENCE_REFRESH_MS = "5"

import type { ViewerSession } from "../src/shared/types.ts"
import { applyIssuePresence, resetIssuePresence } from "../server/issue-presence.ts"

const { overridePickerRun } = await import("../server/pickers.ts")

const ROOT = "/home/dawid/dev/xtrm"

function envelope(data: unknown): string {
  return JSON.stringify({ schema: "substrate-cli/v1", ok: true, data })
}

function stub(entries: Record<string, unknown>[], issues: Record<string, unknown>, gh?: (args: string[]) => string): void {
  overridePickerRun(async (file, args) => {
    if (file === "git") return `${ROOT}/.git\n`
    if (file === "gh") {
      if (!gh) throw new Error("gh not stubbed")
      // The shared per-repository PR list (XTRM-1365): empty, so each PR falls back to its own view.
      if (args[0] === "api" && args.some((arg) => /^repos\/[^/]+\/[^/]+\/pulls$/.test(arg))) return "[]"
      return gh(args)
    }
    assert.equal(file, "sb")
    const verb = args.slice(0, 2).join(" ")
    if (verb === "project list") return envelope([{ id: "prj_xtrm", prefix: "XTRM", name: "xtrm" }])
    if (verb === "project links") return envelope({ links: [{ gitRoot: ROOT, projectId: "prj_xtrm" }] })
    if (verb === "journal feed") return envelope({ entries })
    if (verb === "issue show") return envelope(issues[args[2]!] ?? { title: "", claim: null })
    throw new Error(`unexpected sb ${args.join(" ")}`)
  })
}

function session(agents: Partial<ViewerSession["agents"][number]>[]): ViewerSession[] {
  return [{ name: "s", host: "local", agents } as unknown as ViewerSession]
}

test("a live claim wins over the last journal, an expired one falls back to it", async () => {
  const now = Date.now()
  stub(
    [
      { issueRef: "XTRM-1", participantId: "held", activationId: null, createdAt: now - 1000 },
      { issueRef: "XTRM-2", participantId: "stale", activationId: null, createdAt: now - 1000 },
      { issueRef: "XTRM-4", participantId: "plain", activationId: null, createdAt: now - 1000 },
      { issueRef: "XTRM-5", participantId: "specialist::pr-reviewer", activationId: "act:abc", createdAt: now - 1000 },
    ],
    {
      "XTRM-1": { title: "Held issue", claim: { holder: "held", activationId: null, expiresAt: now + 60_000, releasedAt: null } },
      "XTRM-2": { title: "Stale issue", claim: { holder: "stale", activationId: null, expiresAt: now - 60_000, releasedAt: null } },
      "XTRM-4": { title: "Journaled issue", claim: null },
      "XTRM-5": { title: "Review issue", claim: { holder: "specialist::pr-reviewer", activationId: "act:abc", expiresAt: now + 60_000, releasedAt: null } },
    },
  )
  resetIssuePresence()
  const sessions = session([
    { name: "a", holder: "held" },
    { name: "b", holder: "stale" },
    { name: "c", holder: "plain" },
    { name: "d", holder: "nobody" },
    { name: "e", holder: "specialist::worker", specialists: [{ id: "act:abc" } as never] },
  ] as never)
  await applyIssuePresence(sessions)
  const said = sessions[0]!.agents.map((agent) => agent.issueNow ?? null)
  assert.deepEqual(said[0], { ref: "XTRM-1", title: "Held issue", state: "claim" })
  assert.deepEqual(said[1], { ref: "XTRM-2", title: "Stale issue", state: "journal" })
  assert.deepEqual(said[2], { ref: "XTRM-4", title: "Journaled issue", state: "journal" })
  assert.equal(said[3], null)
  assert.equal(said[4], null)
  const activation = sessions[0]!.agents[4]!.specialists![0]!
  assert.deepEqual(activation.issueNow, { ref: "XTRM-5", title: "Review issue", state: "claim" })
  overridePickerRun(null)
  resetIssuePresence()
})

async function settle(holder: string, want: string | null): Promise<unknown> {
  for (let i = 0; i < 60; i += 1) {
    const sessions = session([{ name: "a", holder }] as never)
    await applyIssuePresence(sessions)
    const got = sessions[0]!.agents[0]!.issueNow ?? null
    if ((got?.ref ?? null) === want) return got
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return "never reached"
}

test("an issue that was shown stays after its claim expires and nothing replaces it", async () => {
  const now = Date.now()
  stub(
    [{ issueRef: "XTRM-7", participantId: "held", activationId: null, createdAt: now - 1000 }],
    { "XTRM-7": { title: "Held issue", claim: { holder: "held", activationId: null, expiresAt: now + 60_000, releasedAt: null } } },
  )
  resetIssuePresence()
  assert.deepEqual(await settle("held", "XTRM-7"), { ref: "XTRM-7", title: "Held issue", state: "claim" })

  // The claim is gone and no journal entry exists: the next snapshot is empty, the line stays.
  overridePickerRun(null)
  stub([], {})
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(await settle("held", "XTRM-7"), { ref: "XTRM-7", title: "Held issue", state: "claim" })

  // A new issue taken replaces it.
  overridePickerRun(null)
  stub(
    [{ issueRef: "XTRM-9", participantId: "held", activationId: null, createdAt: now }],
    { "XTRM-9": { title: "New issue", claim: { holder: "held", activationId: null, expiresAt: now + 60_000, releasedAt: null } } },
  )
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(await settle("held", "XTRM-9"), { ref: "XTRM-9", title: "New issue", state: "claim" })
  overridePickerRun(null)
  resetIssuePresence()
})

test("a failed project lookup is not cached for the project TTL: it retries after the picker backoff (XTRM-1349)", async (t) => {
  // Start the mocked clock at the real time: presence compares against cache stamps initialised to 0.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() })
  const now = Date.now()
  let listCalls = 0
  let failing = true
  overridePickerRun(async (file, args) => {
    if (file === "git") return `${ROOT}/.git\n`
    assert.equal(file, "sb")
    const verb = args.slice(0, 2).join(" ")
    if (verb === "project list") {
      listCalls += 1
      if (failing) throw new Error("sb unavailable")
      return envelope([{ id: "prj_xtrm", prefix: "XTRM", name: "xtrm" }])
    }
    if (verb === "project links") return envelope({ links: [{ gitRoot: ROOT, projectId: "prj_xtrm" }] })
    if (verb === "journal feed") return envelope({ entries: [{ issueRef: "XTRM-41", participantId: "held", activationId: null, createdAt: now - 1000 }] })
    if (verb === "issue show") return envelope({ title: "Recovered", claim: { holder: "held", activationId: null, expiresAt: now + 3_600_000, releasedAt: null } })
    throw new Error(`unexpected sb ${args.join(" ")}`)
  })
  const flush = async () => { for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve)) }
  try {
    resetIssuePresence()
    const sessions = session([{ name: "a", holder: "held" }] as never)
    await applyIssuePresence(sessions)
    assert.equal(sessions[0]!.agents[0]!.issueNow ?? null, null)
    assert.equal(listCalls, 1)
    // Past the 5 ms refresh window but inside the picker failure backoff: the background
    // refresh re-asks presence, which re-asks the picker cache — still no new spawn.
    t.mock.timers.tick(10)
    await applyIssuePresence(sessions)
    await flush()
    assert.equal(listCalls, 1)
    // Past the backoff window the fixed source is retried and picked up, not wedged for 5 min.
    t.mock.timers.tick(46_000)
    failing = false
    let got: unknown = null
    for (let i = 0; i < 20 && got === null; i += 1) {
      const pass = session([{ name: "a", holder: "held" }] as never)
      await applyIssuePresence(pass)
      got = pass[0]!.agents[0]!.issueNow ?? null
      if (got === null) await flush()
    }
    assert.deepEqual(got, { ref: "XTRM-41", title: "Recovered", state: "claim" })
    assert.equal(listCalls, 2)
  } finally {
    t.mock.timers.reset()
    overridePickerRun(null)
    resetIssuePresence()
  }
})

test("displayAgentName strips only the launcher's own repo-provider prefix", async () => {
  const { displayAgentName } = await import("../src/lib/format.ts")
  assert.equal(displayAgentName("market-data-xt-claude-MMD-6755-card-worker", "market-data", "claude"), "MMD-6755-card-worker")
  assert.equal(displayAgentName("core-xt-pi-7vsx", "core", "pi"), "7vsx")
  assert.equal(displayAgentName("xtrm-xt-pi-mrdz", "xtrm", "pi"), "mrdz")
  // Another repo or provider in the prefix is not this agent's; leave the name whole.
  assert.equal(displayAgentName("platform-xt-claude-PROGRAM-4-beta-lead-2", "market-data", "claude"), "platform-xt-claude-PROGRAM-4-beta-lead-2")
  assert.equal(displayAgentName("market-data-xt-pi-x", "market-data", "claude"), "market-data-xt-pi-x")
  assert.equal(displayAgentName("market-data-xt-claude-", "market-data", "claude"), "market-data-xt-claude-")
  assert.equal(displayAgentName("plain-name", null, "pi"), "plain-name")
})

test("a failed first load is remembered instead of blocking every discovery pass", async () => {
  process.env.THREADS_ISSUE_PRESENCE_REFRESH_MS = "1000"
  let feeds = 0
  overridePickerRun(async (file, args) => {
    if (file === "git") return `${ROOT}/.git\n`
    assert.equal(file, "sb")
    const verb = args.slice(0, 2).join(" ")
    if (verb === "project list") return envelope([{ id: "prj_xtrm", prefix: "XTRM", name: "xtrm" }])
    if (verb === "project links") return envelope({ links: [{ gitRoot: ROOT, projectId: "prj_xtrm" }] })
    if (verb === "journal feed") {
      feeds += 1
      throw new Error("sb unavailable")
    }
    throw new Error(`unexpected sb ${args.join(" ")}`)
  })
  try {
    resetIssuePresence()
    const sessions = session([{ name: "a", holder: "held" }] as never)
    await applyIssuePresence(sessions)
    assert.equal(sessions[0]!.agents[0]!.issueNow ?? null, null)
    assert.equal(feeds, 1)
    await applyIssuePresence(sessions)
    assert.equal(feeds, 1, "the next pass reused the remembered failed snapshot")
  } finally {
    process.env.THREADS_ISSUE_PRESENCE_REFRESH_MS = "5"
    overridePickerRun(null)
    resetIssuePresence()
  }
})

test("the primary PR rides the issue line: merged observed, open assumed, absent when unlinked", async () => {
  const now = Date.now()
  stub(
    [
      { issueRef: "XTRM-21", participantId: "merged", activationId: null, createdAt: now - 1000 },
      { issueRef: "XTRM-22", participantId: "fresh", activationId: null, createdAt: now - 1000 },
      { issueRef: "XTRM-23", participantId: "plain", activationId: null, createdAt: now - 1000 },
    ],
    {
      "XTRM-21": {
        title: "Merged PR issue",
        claim: { holder: "merged", activationId: null, expiresAt: now + 60_000, releasedAt: null },
        primaryPr: { repository: "xtrm-dev/xtrm", number: 550, relation: "created_from", url: "https://example.test/pr/550", state: "merged", stateSource: "observed", title: "feat", mergedAt: now - 5000 },
      },
      "XTRM-22": {
        title: "Assumed PR issue",
        claim: { holder: "fresh", activationId: null, expiresAt: now + 60_000, releasedAt: null },
        primaryPr: { repository: "xtrm-dev/xtrm", number: 551, relation: "created_from", url: null, state: "open", stateSource: "assumed", title: null, mergedAt: null },
      },
      "XTRM-23": { title: "No PR issue", claim: { holder: "plain", activationId: null, expiresAt: now + 60_000, releasedAt: null }, primaryPr: null },
    },
  )
  resetIssuePresence()
  const sessions = session([
    { name: "a", holder: "merged" },
    { name: "b", holder: "fresh" },
    { name: "c", holder: "plain" },
  ] as never)
  await applyIssuePresence(sessions)
  const said = sessions[0]!.agents.map((agent) => agent.issueNow ?? null)
  assert.deepEqual(said[0]!.pr, { repository: "xtrm-dev/xtrm", number: 550, state: "merged", draft: false, verified: true, url: "https://example.test/pr/550" })
  assert.deepEqual(said[1]!.pr, { repository: "xtrm-dev/xtrm", number: 551, state: "open", draft: false, verified: false, url: null })
  assert.equal(said[2]!.pr, undefined)
})

test("an assumed PR is re-read from GitHub: its actual state and draft flag win", async () => {
  const now = Date.now()
  stub(
    [{ issueRef: "XTRM-31", participantId: "h", activationId: null, createdAt: now - 1000 }],
    {
      "XTRM-31": {
        title: "Draft PR issue",
        claim: { holder: "h", activationId: null, expiresAt: now + 60_000, releasedAt: null },
        primaryPr: { repository: "xtrm-dev/xtrm", number: 552, relation: "created_from", url: null, state: "open", stateSource: "assumed", title: null, mergedAt: null },
      },
    },
    (args) => {
      assert.deepEqual(args, ["pr", "view", "552", "--repo", "xtrm-dev/xtrm", "--json", "state,isDraft,url"])
      return JSON.stringify({ state: "CLOSED", isDraft: true, url: "https://example.test/pr/552" })
    },
  )
  resetIssuePresence()
  const sessions = session([{ name: "a", holder: "h" }] as never)
  await applyIssuePresence(sessions)
  const said = sessions[0]!.agents.map((agent) => agent.issueNow ?? null)
  assert.deepEqual(said[0]!.pr, { repository: "xtrm-dev/xtrm", number: 552, state: "closed", draft: true, verified: true, url: "https://example.test/pr/552" })
})

test("only issues a live pane shows have their PR state read from GitHub (XTRM-1365)", async () => {
  const now = Date.now()
  const pr = (number: number) => ({ repository: "xtrm-dev/xtrm", number, state: "open", stateSource: "assumed", mergedAt: null, url: null })
  const views: string[] = []
  stub(
    [
      { issueRef: "XTRM-10", participantId: "here", activationId: null, createdAt: now - 1000 },
      { issueRef: "XTRM-11", participantId: "gone", activationId: null, createdAt: now - 1000 },
    ],
    {
      "XTRM-10": { title: "Shown", claim: null, primaryPr: pr(10) },
      "XTRM-11": { title: "No pane", claim: null, primaryPr: pr(11) },
    },
    (args) => {
      views.push(args[2]!)
      return JSON.stringify({ state: "MERGED", isDraft: false, url: `https://github.com/xtrm-dev/xtrm/pull/${args[2]}` })
    },
  )
  resetIssuePresence()
  try {
    const sessions = session([{ name: "a", holder: "here" }] as never)
    await applyIssuePresence(sessions)
    assert.deepEqual(views, ["10"], "the holder without a pane costs no gh call")
    assert.equal(sessions[0]!.agents[0]!.issueNow?.pr?.state, "merged")
  } finally {
    overridePickerRun(null)
    resetIssuePresence()
  }
})
