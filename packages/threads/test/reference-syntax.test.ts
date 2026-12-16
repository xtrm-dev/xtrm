import test from "node:test"
import assert from "node:assert/strict"
import { githubOrigin, githubPullUrl, pullTarget, remarkReferences, referenceFromHref } from "../src/lib/reference-syntax.ts"

test("bare pull numbers need an actual repository; canonical references own their scope", () => {
  assert.equal(pullTarget("#42", null), null)
  assert.deepEqual(pullTarget("#42", "Example/One"), { repository: "example/one", number: 42 })
  assert.deepEqual(pullTarget("Other/Two#42", "Example/One"), { repository: "other/two", number: 42 })
  for (const bad of ["../..#2", "owner/repo#0", "owner/repo#999999999999999999999", "https://github.com/owner/repo#1"]) assert.equal(pullTarget(bad, null), null)
  assert.deepEqual(githubPullUrl("https://github.com/Example/One/pull/42"), { repository: "example/one", number: 42 })
})

test("origin never infers an owner from a path or exposes credentials", () => {
  for (const origin of ["git@github.com:Owner/Repo.git", "https://github.com/Owner/Repo.git", "ssh://git@github.com/Owner/Repo.git"]) assert.equal(githubOrigin(origin), "owner/repo")
  for (const origin of ["https://user:token@github.com/Owner/Repo.git", "https://gitlab.com/Owner/Repo", "/tmp/repo", "https://github.com.evil.example/Owner/Repo"]) assert.equal(githubOrigin(origin), null)
})

test("shared syntax leaves code and authored links intact", () => {
  const code = { type: "inlineCode", value: "#42" }
  const link = { type: "link", url: "https://example.com", children: [{ type: "text", value: "XTRM-17" }] }
  const tree = { type: "paragraph", children: [{ type: "text", value: "@jira:DEMO-23 @issue:XTRM-17 owner/repo#42 #43 XTRM-18" }, code, link] }
  remarkReferences()(tree)
  assert.ok(tree.children.includes(code))
  assert.ok(tree.children.includes(link))
  const refs = tree.children.filter((node) => "url" in node && node !== link).map((node) => referenceFromHref((node as { url?: string }).url))
  assert.deepEqual(refs, [{ kind: "jira", ref: "DEMO-23" }, { kind: "issue", ref: "XTRM-17" }, { kind: "pr", ref: "owner/repo#42" }, { kind: "pr", ref: "#43" }, { kind: "key", ref: "XTRM-18" }])
})
