import { test } from "node:test"
import assert from "node:assert/strict"
import { inspectorIssueLinks, inspectorIssueDetail, inspectorPullDetail, overridePickerRun } from "../server/pickers.ts"

const envelope = (data: unknown) => JSON.stringify({ schema: "substrate-cli/v1", ok: true, data })
const wire = { id: "issue-1", humanRef: "XTRM-1", locator: "XTRM-2.1", title: "Test", kind: "task", lifecycleState: "open", readinessState: "claimed",
  revision: 1, dispatchable: false, contract: {}, pullRequests: [{ id: 1, repository: "owner/repo", number: 12, relation: "created_from", title: "Delivery", state: "open", stateSource: "observed", createdAt: 123 }] }
test("links and issue drawer reuse one bounded issue read and preserve stored PR association", async () => {
  const calls: string[][] = []
  overridePickerRun(async (bin, argv) => {
    assert.equal(bin, "sb")
    calls.push(argv)
    if (argv[0] === "issue" && argv[1] === "show") return envelope(wire)
    if (argv[0] === "journal") throw new Error("unavailable")
    return envelope({})
  })
  try {
    const links = await inspectorIssueLinks("XTRM-1")
    assert.equal(links.links[0]?.number, 12)
    assert.equal(links.links[0]?.relation, "created_from")
    const issue = await inspectorIssueDetail("XTRM-1")
    assert.equal(issue.title, "Test")
    assert.equal(issue.readiness, "claimed")
    assert.match(issue.journalError ?? "", /unavailable/)
    assert.equal(calls.filter(args => args[0] === "issue" && args[1] === "show").length, 1)
    assert(calls.some(args => args.includes("--tail") && args.includes("100")))
  } finally { overridePickerRun(null) }
})
test("PR detail shares Console mapper; partial check read is unknown, not passing", async () => {
  const calls: string[][] = []
  overridePickerRun(async (bin,args) => {
    assert.equal(bin,"gh")
    assert.deepEqual(args.slice(0,3),["api","--method","GET"])
    calls.push(args)
    const endpoint = args[3]
    if (endpoint === "repos/owner/repo/pulls/12") return JSON.stringify({ number:12,title:"Delivery",state:"open",draft:true,html_url:"https://github.com/owner/repo/pull/12",head:{ref:"xt/work",sha:"a".repeat(40)},base:{ref:"main"},user:{login:"lead"},created_at:"2026-01-01T00:00:00Z",mergeable:true,mergeable_state:"clean" })
    if (endpoint.endsWith("check-runs")) return JSON.stringify({check_runs:[{status:"completed",conclusion:"success"}]})
    if (endpoint.endsWith("/status")) throw new Error("unavailable")
    if (endpoint.endsWith("/reviews")) return JSON.stringify([{id:1,state:"APPROVED",user:{login:"reviewer"},submitted_at:"2026-01-01T00:00:00Z"}])
    return "[]"
  })
  try {
    const pull = await inspectorPullDetail("owner/repo",12)
    assert.equal(pull.title,"Delivery")
    assert.equal(pull.draft,true)
    assert.equal(pull.review,"approved")
    assert.equal(pull.reviews[0]?.author,"reviewer")
    assert.equal(pull.checks,null)
    assert.equal(pull.mergeable,true)
    assert(calls.length <= 8)
    assert(calls.slice(1).every(args=>args.includes("per_page=100")))
  } finally { overridePickerRun(null) }
})
test("PR identity mismatch rejects the result before further source reads", async () => {
  let calls=0
  overridePickerRun(async () => { calls++; return JSON.stringify({number:13,html_url:"https://github.com/owner/repo/pull/13"}) })
  try { await assert.rejects(inspectorPullDetail("owner/repo",12),/identity/); assert.equal(calls,1) }
  finally { overridePickerRun(null) }
})
