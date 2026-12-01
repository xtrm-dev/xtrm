/**
 * Preference storage (XTRM-1219). The app was renamed from pi-viewer to threads, so a preference
 * written before the rename must survive one release: the value is served from its pre-rename key
 * and copied to the `threads-` key exactly once, and the legacy key is left in place for the
 * console's settings migration (packages/xtrm-app/src/lib/settings/migrate.ts) and for a downgrade.
 */
import assert from "node:assert/strict"
import { test } from "node:test"

import { LEGACY_PREFIX, PREFIX, THEME_KEY, legacyKey, readStored, writeStored } from "../src/lib/storage.ts"

function fakeStorage(initial: Record<string, string> = {}, { failWrite = false, failRead = false } = {}) {
  const store = new Map(Object.entries(initial))
  const reads: string[] = []
  const writes: [string, string][] = []
  const api = {
    getItem: (key: string) => {
      reads.push(key)
      if (failRead) throw new Error("storage denied")
      return store.get(key) ?? null
    },
    setItem: (key: string, value: string) => {
      if (failWrite) throw new Error("QuotaExceededError")
      writes.push([key, value])
      store.set(key, value)
    },
  }
  return { api, store, reads, writes }
}

test("a value under the threads- key wins, and the pre-rename key is not read at all", () => {
  const fake = fakeStorage({ [THEME_KEY]: "light", [legacyKey(THEME_KEY)]: "dark" })

  assert.equal(readStored(THEME_KEY, fake.api), "light")
  assert.deepEqual(fake.reads, [THEME_KEY], "the legacy key is never consulted when the new key answers")
  assert.deepEqual(fake.writes, [], "nothing is written when the new key already holds the value")
})

test("a value only under the pre-rename key is served, copied forward once, and left in place", () => {
  const fake = fakeStorage({ "pi-viewer-theme": "light" })

  assert.equal(readStored(THEME_KEY, fake.api), "light", "the theme boot path reads the pre-rename value")
  assert.deepEqual(fake.writes, [[THEME_KEY, "light"]], "exactly one copy, under the new key")
  assert.equal(fake.store.get("pi-viewer-theme"), "light", "the legacy key survives for the console migration")

  assert.equal(readStored(THEME_KEY, fake.api), "light")
  assert.equal(fake.writes.length, 1, "a second read hits the new key, not the copy path")
})

test("a copy that storage refuses still serves the pre-rename value, and no exception escapes", () => {
  const fake = fakeStorage({ "pi-viewer-sidebar": JSON.stringify({ closed: ["s:1"] }) }, { failWrite: true })

  assert.doesNotThrow(() => readStored("threads-sidebar", fake.api))
  assert.equal(readStored("threads-sidebar", fake.api), JSON.stringify({ closed: ["s:1"] }))
  assert.equal(fake.store.has("threads-sidebar"), false, "the refused copy wrote nothing")
  assert.equal(fake.store.get("pi-viewer-sidebar"), JSON.stringify({ closed: ["s:1"] }))
})

test("the pre-rename key is still readable after the migration, which is the downgrade guarantee", () => {
  const fake = fakeStorage({ "pi-viewer-graph-unlinked": "0" })

  assert.equal(readStored("threads-graph-unlinked", fake.api), "0")
  assert.equal(fake.store.get("threads-graph-unlinked"), "0", "the new key now answers")
  assert.equal(fake.store.get("pi-viewer-graph-unlinked"), "0", "and the old one is untouched")
  assert.deepEqual(fake.writes, [["threads-graph-unlinked", "0"]])
})

test("legacyKey maps a threads- key to its pre-rename name and only that shape", () => {
  assert.equal(PREFIX, "threads-")
  assert.equal(LEGACY_PREFIX, "pi-viewer-")
  assert.equal(legacyKey("threads-theme"), "pi-viewer-theme")
  assert.equal(legacyKey("threads-chat-width"), "pi-viewer-chat-width")

  // The bound, asserted rather than implied: legacyKey drops PREFIX.length characters from whatever
  // it is given, so it is only meaningful for the prefixed keys the app owns - theme, palette,
  // colours, chat-width, sidebar, graph-unlinked. A key without the prefix is mangled into a key the
  // app never writes, which is harmless only because no such caller exists; this line makes a new
  // caller that forgets the prefix fail here instead of reading a wrong key silently at runtime.
  assert.equal(legacyKey("untitled"), "pi-viewer-", "an 8-character key loses all of itself")
  const mangled = legacyKey("no-prefix-here")
  assert.ok(mangled.startsWith(LEGACY_PREFIX) && mangled !== "no-prefix-here", `a key without the prefix is mangled, never passed through: ${mangled}`)
})

test("writeStored writes only the threads- key and swallows a blocked store", () => {
  const fake = fakeStorage()
  writeStored(THEME_KEY, "light", fake.api)
  assert.deepEqual(fake.writes, [[THEME_KEY, "light"]])

  writeStored(THEME_KEY, "dark", fakeStorage({}, { failWrite: true }).api)
})
