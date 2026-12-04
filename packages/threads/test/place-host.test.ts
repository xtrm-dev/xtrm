import { strict as assert } from "node:assert"
import { readFileSync } from "node:fs"
import { test } from "node:test"

import { placeHost } from "../src/lib/host-glyph.ts"

/**
 * One host must read exactly as it did before two hosts existed: the Place row names the machine only when the
 * branch is another one (design §3.1, PR #551 review 9).
 */
test("the Place row names a host only when it is not this machine", () => {
  assert.equal(placeHost(undefined, "studio"), undefined)
  assert.equal(placeHost(null, "studio"), undefined)
  assert.equal(placeHost("studio", "studio"), undefined, "the local host is not printed")
  assert.equal(placeHost("attic", "studio"), "attic", "another machine is named")
  assert.equal(placeHost("attic", undefined), "attic", "a host is named when this one is not known yet")
})

test("the presence line asks the shared rule instead of printing whatever the branch carries", () => {
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8")
  assert.match(app, /host=\{placeHost\(scopedBranch\?\.host, localHostId\)\}/, "the call site uses the rule")
  assert.doesNotMatch(app, /host=\{scopedBranch\?\.host\}/, "the branch host is not passed through unfiltered")
})
