import test from "node:test"
import assert from "node:assert/strict"
import { peekPullReference, resolveReference } from "../src/lib/reference-resolver.ts"

test("resolutions share in-flight requests; repo scope and provider precedence are preserved", async () => {
  const original = globalThis.fetch
  const calls: string[] = []
  globalThis.fetch = async (input) => {
    const url = new URL(String(input), "http://localhost")
    calls.push(url.pathname + url.search)
    if (url.pathname.endsWith("/pr")) {
      const [repo, number] = url.searchParams.get("ref")!.split("#")
      return Response.json({ pull: { state: "merged", draft: false, title: "Verified", url: `https://github.com/${repo}/pull/${number}` } })
    }
    if (url.pathname.endsWith("/substrate")) {
      const ref = url.searchParams.get("ref")
      if (ref === "FAIL-1") return new Response("", { status: 502 })
      return Response.json({ issue: ref === "DEMO-7" ? { ref, title: "Substrate", lifecycle: "open" } : null })
    }
    return Response.json({ issue: { key: url.searchParams.get("key"), summary: "Jira", status: "Open", url: "https://example.atlassian.net/browse/DEMO-8" } })
  }
  try {
    const pr = { kind: "pr", ref: "#42" } as const
    assert.equal(peekPullReference(pr, "owner/one"), null)
    const a = resolveReference(pr, "owner/one")
    const b = resolveReference(pr, "owner/one")
    assert.equal(a, b)
    assert.equal((await a)?.kind, "pr")
    assert.equal(peekPullReference(pr, "owner/one")?.title, "Verified")
    assert.equal(peekPullReference({ kind: "pr", ref: "OWNER/ONE#42" }, null)?.state, "merged")
    assert.equal(peekPullReference(pr, "owner/two"), null)
    assert.equal((await resolveReference(pr, "owner/two"))?.kind, "pr")
    assert.equal(await resolveReference(pr, null), null)
    assert.equal(calls.length, 2)
    assert.equal((await resolveReference({ kind: "key", ref: "DEMO-7" }, "owner/one"))?.kind, "issue")
    assert.equal((await resolveReference({ kind: "key", ref: "DEMO-8" }, "owner/one"))?.kind, "jira")
    const before = calls.length
    assert.equal(await resolveReference({ kind: "key", ref: "FAIL-1" }, "owner/one"), null)
    assert.equal(calls.length, before + 1, "failed Substrate read cannot authorize Jira fallback")
    assert.equal(await resolveReference({ kind: "issue", ref: "DEMO-9" }, "owner/one"), null)
  } finally { globalThis.fetch = original }
})
