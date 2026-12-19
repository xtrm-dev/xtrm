import test from "node:test"
import assert from "node:assert/strict"
import { indexIntercomAuthors } from "../src/lib/intercom-author.ts"

test("intercom uses the sender's verified scope and never the recording pane for received messages", () => {
  const sender = { id: "%2", name: "worker", githubRepo: "owner/source" }
  const recipient = { id: "%1", name: "manager", githubRepo: "owner/destination" }
  const lookup = indexIntercomAuthors([sender, recipient])
  const event = { agentId: recipient.id, intercom: { direction: "received" as const, from: "worker", to: "manager", body: "#2301" } }
  assert.equal(lookup(event), sender)
  assert.equal(lookup({ ...event, intercom: { ...event.intercom, from: "unknown" } }), undefined)
  assert.equal(lookup({ ...event, intercom: { ...event.intercom, from: "unknown", fromId: sender.id } }), sender)
  assert.equal(lookup({ ...event, intercom: { ...event.intercom, direction: "sent" } }), recipient)
  const ambiguous = indexIntercomAuthors([sender, recipient, { ...sender, id: "%3" }])
  assert.equal(ambiguous(event), undefined)
  assert.equal(ambiguous({ ...event, intercom: { ...event.intercom, fromId: sender.id } }), sender)
})
