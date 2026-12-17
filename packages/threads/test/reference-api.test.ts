import assert from "node:assert/strict"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import test from "node:test"

import { handleApi } from "../server/api.ts"
import { overridePickerRun } from "../server/pickers.ts"

function envelope(data: unknown): string {
  return JSON.stringify({ schema: "substrate-cli/v1", ok: true, data })
}

interface Reply {
  status: number
  body: Record<string, unknown>
}

async function read(path: string, init?: RequestInit): Promise<Reply> {
  const server = createServer((req, res) => {
    void handleApi(req, res).then((handled) => {
      if (!handled) res.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = (server.address() as AddressInfo).port
  try {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, init)
    return { status: response.status, body: (await response.json()) as Record<string, unknown> }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

const PROJECT = { id: "prj_xtrm", prefix: "XTRM", name: "xtrm" }
const ISSUE_ROW = {
  humanRef: "XTRM-12",
  locator: "XTRM-12",
  title: "Reference read issue",
  lifecycleState: "open",
  readinessState: "ready",
  dispatchable: true,
  claimState: "none",
  kind: "task",
  priority: 1,
  scrutiny: "HIGH",
  revision: 3,
  blockedBy: [],
  parentRef: null,
}
const PULL = {
  state: "OPEN",
  isDraft: false,
  title: "Reference pull",
  url: "https://github.com/owner/repo/pull/42",
  author: { login: "alice" },
  headRefName: "feat",
  baseRefName: "main",
}

function stub(options: { issuesThrow?: boolean; ghThrow?: boolean; pullUrl?: string } = {}): void {
  overridePickerRun(async (file, args) => {
    if (file === "sb") {
      const verb = args.slice(0, 2).join(" ")
      if (verb === "project list") return envelope([PROJECT])
      if (verb === "project links") return envelope({ links: [{ gitRoot: "/tmp", projectId: PROJECT.id }] })
      if (verb === "issue query") {
        if (options.issuesThrow) throw new Error("sb unavailable")
        return envelope({ rows: [ISSUE_ROW], hasMore: false })
      }
      throw new Error(`unexpected sb ${args.join(" ")}`)
    }
    assert.equal(file, "gh")
    assert.deepEqual(args, ["pr", "view", "42", "--repo", "owner/repo", "--json", "state,isDraft,title,url,author,headRefName,baseRefName"])
    if (options.ghThrow) throw new Error("gh unavailable")
    return JSON.stringify({ ...PULL, url: options.pullUrl ?? PULL.url })
  })
}

test("the Substrate reference read resolves a normalized issue and keeps invalid or unavailable reads explicit", async () => {
  stub()
  try {
    const ok = await read("/api/references/substrate?ref=xtrm-12")
    assert.equal(ok.status, 200)
    assert.equal((ok.body.issue as { ref?: string }).ref, "XTRM-12")
    assert.equal((ok.body.issue as { title?: string }).title, "Reference read issue")
    const issue = ok.body.issue as Record<string, unknown>
    assert.deepEqual([issue.kind, issue.priority, issue.scrutiny, issue.revision], ["task", 1, "HIGH", 3])

    const invalid = await read("/api/references/substrate?ref=not%20an%20issue")
    assert.equal(invalid.status, 400)
    assert.match(String(invalid.body.error), /invalid issue reference/)

    stub({ issuesThrow: true })
    const failed = await read("/api/references/substrate?ref=XTRM-12")
    assert.equal(failed.status, 502)
    assert.match(String(failed.body.error), /Substrate reference unavailable/)
  } finally {
    overridePickerRun(null)
  }
})

test("the PR reference read returns a validated GitHub pull, never an arbitrary URL or shell error", async () => {
  stub()
  try {
    const ok = await read("/api/references/pr?ref=owner%2Frepo%2342")
    assert.equal(ok.status, 200)
    assert.deepEqual(ok.body.pull, {
      state: "open",
      draft: false,
      title: "Reference pull",
      url: "https://github.com/owner/repo/pull/42",
      author: "alice",
      headBranch: "feat",
      baseBranch: "main",
    })

    const missingRepo = await read("/api/references/pr?ref=%2342")
    assert.equal(missingRepo.status, 400)
    assert.match(String(missingRepo.body.error), /invalid pull reference/)

    stub({ pullUrl: "https://evil.example/pull/42" })
    const wrongUrl = await read("/api/references/pr?ref=owner%2Frepo%2342")
    assert.equal(wrongUrl.status, 200)
    assert.equal(wrongUrl.body.pull, null)

    stub({ ghThrow: true })
    const failed = await read("/api/references/pr?ref=owner%2Frepo%2342")
    assert.equal(failed.status, 200)
    assert.equal(failed.body.pull, null)
  } finally {
    overridePickerRun(null)
  }
})

test("reference reads validate Jira scope, reject unknown paths and non-GET methods", async () => {
  const badRepo = await read("/api/references/jira/issue?repo=bad&key=DEMO-1")
  assert.equal(badRepo.status, 400)
  assert.match(String(badRepo.body.error), /invalid Jira reference/)

  const badKey = await read("/api/references/jira/issue?repo=owner%2Frepo&key=not-a-key")
  assert.equal(badKey.status, 400)

  const unknown = await read("/api/references/nope")
  assert.equal(unknown.status, 404)
  assert.match(String(unknown.body.error), /unknown reference read/)

  const post = await read("/api/references/substrate?ref=XTRM-12", {
    method: "POST",
    headers: { origin: "http://127.0.0.1:5199", "sec-fetch-site": "same-origin" },
  })
  assert.equal(post.status, 405)
  assert.match(String(post.body.error), /read-only/)
})
