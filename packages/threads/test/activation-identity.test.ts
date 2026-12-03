import assert from "node:assert/strict"
import { afterEach, test } from "node:test"

import { fetchActivation, fetchEvent, type ActivationLocation } from "../src/lib/api.ts"

// XTRM-1140 review round 3: the browser dropped the epoch on the way to the server, so the guard
// at `/api/activation` and `/api/event` could never refuse a request aimed at a pane that a tmux
// restart had replaced. The type makes the omission an error; these assertions make the query
// string itself load-bearing, so a hand-built location cannot quietly lose the field again.
const original = globalThis.fetch
afterEach(() => {
  globalThis.fetch = original
})

function record(): string[] {
  const seen: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    seen.push(String(input instanceof Request ? input.url : input))
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
  }) as typeof fetch
  return seen
}

const location: ActivationLocation = {
  session: "same",
  host: "peer-a",
  tmuxServer: "/tmp/a.sock",
  serverId: "/tmp/a.sock",
  generation: "4100:/tmp/a.sock",
}

test("an activation request carries the generation the row was built from", async () => {
  const seen = record()
  await fetchActivation("%0", "act:1", location).catch(() => undefined)
  assert.equal(seen.length, 1)
  const query = new URL(seen[0], "http://viewer").searchParams
  assert.equal(query.get("generation"), "4100:/tmp/a.sock")
  assert.equal(query.get("h"), "peer-a")
  assert.equal(query.get("t"), "/tmp/a.sock")
  assert.equal(query.get("session"), "same")
})

test("an event detail request carries the generation, not just the socket", async () => {
  const seen = record()
  await fetchEvent("same", "%0", 3, undefined, location).catch(() => undefined)
  assert.equal(seen.length, 1)
  const query = new URL(seen[0], "http://viewer").searchParams
  assert.equal(query.get("generation"), "4100:/tmp/a.sock")
  assert.equal(query.get("h"), "peer-a")
})
