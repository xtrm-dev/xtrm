import assert from "node:assert/strict"
import test from "node:test"

import type { ViewerSession } from "../src/shared/types.ts"
import { applyIssuePresence, resetIssuePresence } from "../server/issue-presence.ts"

const { overridePickerRun } = await import("../server/pickers.ts")

const ROOT = "/home/dawid/dev/xtrm"

function envelope(data: unknown): string {
  return JSON.stringify({ schema: "substrate-cli/v1", ok: true, data })
}

function stub(entries: Record<string, unknown>[], issues: Record<string, unknown>): void {
  overridePickerRun(async (file, args) => {
    if (file === "git") return `${ROOT}/.git\n`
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
