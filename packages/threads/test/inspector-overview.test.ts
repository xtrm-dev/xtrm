import { test } from "node:test"
import assert from "node:assert/strict"
import { groupPulls, inspectorOverview, inspectorSummary, type InspectorPull } from "../src/lib/inspector-overview.ts"
import type { ViewerAgent } from "../src/shared/types.ts"
import type { SystemEvent } from "../src/shared/system-events.ts"
import type { ChannelItem } from "../src/lib/thread.ts"

const agent = (overrides: Partial<ViewerAgent> = {}): ViewerAgent => ({
  id: "%1", paneId: "%1", panePid: 1, provider: "pi", piPid: 2, tmuxSession: "x", windowIndex: 0, windowId: "@1",
  windowName: "threads", paneIndex: 0, name: "lead", role: "lead", title: "", cwd: "/tmp", sessionFile: null,
  sessionId: null, sessionName: null, model: null, thinkingLevel: null, modifiedAt: 0, lastWriteAt: 0, eventCount: 0,
  status: "idle", statusNote: null, ...overrides
})
const event = (id: string, ref: string, at: number, kind: SystemEvent["kind"], extra: Partial<SystemEvent> = {}): ChannelItem => ({
  kind: "system", id, at, agentId: "%1", agentName: "lead", seq: 0,
  system: { id, source: kind.startsWith("journal.") ? "substrate" : "github", ref, at, kind, actor: "lead", ...extra }
})
test("confirmed links nest PRs and never duplicate them in standalone work", () => {
  const overview = inspectorOverview([agent({ issueNow: { ref: "XTRM-1", title: "Work", state: "claim",
    pr: { repository: "xtrm-dev/xtrm", number: 10, state: "open", draft: true, verified: true, url: null } } })],
    [event("a", "xtrm-dev/xtrm#10", 90, "pr.opened"), event("b", "xtrm-dev/xtrm#11", 100, "pr.opened")])
  assert.equal(overview.issues[0]?.pulls[0]?.state, "draft")
  assert.equal(overview.issues[0]?.pulls[0]?.ref, "xtrm-dev/xtrm#10")
  assert.deepEqual(overview.pulls.map(p => p.ref), ["xtrm-dev/xtrm#11"])
})
test("explicit issue links, multiple owners, and case-insensitive PR identities deduplicate", () => {
  const a = agent({ issueNow: { ref: "XTRM-1", title: "One", state: "claim" } })
  const b = agent({ id: "%2", paneId: "%2", name: "worker", issueNow: { ref: "XTRM-2", title: "Two", state: "journal" } })
  const link = { repository: "Xtrm-dev/xtrm", number: 10, relation: "created_from", title: "PR", state: "open", stateSource: "observed", createdAt: 10, mergedAt: null }
  const overview = inspectorOverview([a,b], [event("a","xtrm-dev/xtrm#10",20,"pr.opened")], [{ref:"XTRM-1",links:[link]}, {ref:"XTRM-2",links:[link]}])
  assert.equal(overview.issues.flatMap(i=>i.pulls).length,1)
  assert.equal(overview.issues[0]?.ref,"XTRM-1")
  assert.deepEqual(overview.issues[0]?.pulls[0]?.issueRefs.sort(),["XTRM-1","XTRM-2"])
  assert.equal(overview.pulls.length,0)
})
test("latest current-head review wins; previous-head review never changes status", () => {
  const rows = [event("b","xtrm-dev/xtrm#10",20,"review.fail",{previousHead:true}),event("a","xtrm-dev/xtrm#10",10,"review.pass"),
    event("a","xtrm-dev/xtrm#10",10,"review.pass")]
  const result = inspectorOverview([agent()], rows)
  assert.equal(result.pulls[0]?.review?.kind,"review.pass")
  assert.equal(result.events.length,2)
  assert.equal(result.events[0]?.id,"b")
})
test("no PR relationship from similar repository, prose, or invalid reference; latest event order", () => {
  const overview = inspectorOverview([agent({issue:"XTRM-2"})], [event("a","xtrm-dev/xtrm#12",12,"pr.opened"),event("b","xtrm-dev/xtrm#9",99,"pr.merged"),event("c","bad",200,"pr.opened")])
  assert.equal(overview.issues[0]?.pulls.length,0)
  assert.deepEqual(overview.pulls.map(p=>p.ref),["xtrm-dev/xtrm#9","xtrm-dev/xtrm#12"])
})

const pull = (ref: string, state: InspectorPull["state"], at: number): InspectorPull => ({ ref, title: null, state, verified: false, at, review: null, issueRefs: [] })
test("groupPulls features the newest active and newest merged, the rest collapse (XTRM-1362)", () => {
  const groups = groupPulls([
    pull("o/r#1", "merged", 10), pull("o/r#2", "open", 30), pull("o/r#3", "draft", 40),
    pull("o/r#4", "merged", 50), pull("o/r#5", "closed", 60), pull("o/r#6", null, 70),
  ])
  assert.equal(groups.active?.ref, "o/r#3", "newest active wins, draft over older open")
  assert.equal(groups.finished?.ref, "o/r#4", "newest merged, even though a closed PR is newer")
  assert.deepEqual(groups.earlier.map(p => p.ref), ["o/r#6", "o/r#5", "o/r#2", "o/r#1"], "earlier remainder newest-first, unknown-state included")
})
test("groupPulls falls back to the newest closed PR and handles empty/singleton lists", () => {
  const closedOnly = groupPulls([pull("o/r#1", "closed", 10), pull("o/r#2", "closed", 20)])
  assert.equal(closedOnly.active, undefined)
  assert.equal(closedOnly.finished?.ref, "o/r#2")
  assert.deepEqual(closedOnly.earlier.map(p => p.ref), ["o/r#1"])
  assert.deepEqual(groupPulls([]), { active: undefined, finished: undefined, earlier: [] })
  const single = groupPulls([pull("o/r#9", "merged", 5)])
  assert.equal(single.finished?.ref, "o/r#9")
  assert.equal(single.earlier.length, 0, "no toggle when everything is featured")
})

test("summary counts issues, unique PR states, specialists and events", () => {
  const overview = inspectorOverview([
    agent({ issueNow: { ref: "XTRM-1", title: "Work", state: "claim", pr: { repository: "xtrm-dev/xtrm", number: 10, state: "open", draft: false, verified: true, url: null } } }),
    agent({ id: "%2", paneId: "%2", name: "worker", issue: "XTRM-2" }),
  ], [event("a", "xtrm-dev/xtrm#11", 20, "pr.merged"), event("b", "xtrm-dev/xtrm#10", 30, "pr.merged"), event("c", "xtrm-dev/xtrm#12", 10, "pr.draft"), event("d", "xtrm-dev/xtrm#13", 10, "pr.closed")])
  const summary = inspectorSummary(overview)
  assert.equal(summary.issues, 2)
  assert.deepEqual(summary.pulls, { total: 4, open: 1, draft: 1, merged: 1, closed: 1, unknown: 0 })
  assert.equal(summary.events, 4)
})
