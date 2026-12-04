import { strict as assert } from "node:assert"
import { readFileSync } from "node:fs"
import { test } from "node:test"

/**
 * The scope rule for pending rows is only useful if the view asks it. A test that restates the filter locally
 * stayed green while `App.tsx` matched bare pane ids, which is exactly the collision the review found, so this
 * one reads the view (PR #551 review 8).
 */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8")

test("the thread view scopes pending rows through the shared rule", () => {
  assert.match(app, /scopeOptimistic = useMemo\(\(\) => optimisticInScope\(optimistic, agents\)/, "the view calls the shared rule")
  assert.doesNotMatch(app, /ids\.has\(message\.paneId\)/, "the view does not scope pending rows by pane id")
})

test("the composer records the instance the prompt was sent to", () => {
  assert.match(app, /key: agentInstanceKey\(agent\)/, "the pending row carries the instance key")
})
