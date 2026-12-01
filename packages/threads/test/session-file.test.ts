/** The session file a restarted pane owns (operator, 2026-12-01: a working pane showed "quiet for 862m"). */
import assert from "node:assert/strict"
import { test } from "node:test"
import { pickSessionFile } from "../server/discover.ts"

const at = (iso: string) => Date.parse(iso)
const file = (name: string, mtimeMs: number) => ({ file: `/sessions/${name}.jsonl`, mtimeMs })

const STALE = file("stale", at("2026-12-01T01:38:57Z"))
const LIVE = file("live", at("2026-12-01T14:16:00Z"))
const OTHER = file("other", at("2026-12-01T12:40:00Z"))
/** The live process started after the stale file's last write. */
const START = at("2026-12-01T01:39:08Z")

const names: Record<string, string | null> = {
  "/sessions/stale.jsonl": "xtrm-xt-pi-specnest-events-build",
  "/sessions/live.jsonl": null,
  "/sessions/other.jsonl": null,
}
const nameOf = (path: string) => names[path] ?? null

test("a name recorded by an earlier run does not win over the file the process writes", () => {
  // Newest first, as `sessionFiles` returns them.
  assert.equal(pickSessionFile([LIVE, OTHER, STALE], "xtrm-xt-pi-specnest-events-build", START, nameOf), LIVE.file)
})

test("the newest living file is the fallback when no living file carries the name", () => {
  assert.equal(pickSessionFile([LIVE, OTHER, STALE], "a-name-nothing-has", START, nameOf), LIVE.file)
})

test("a named living file still wins over a newer unnamed one", () => {
  const named = file("named", at("2026-12-01T13:00:00Z"))
  const newer = file("newer", at("2026-12-01T14:00:00Z"))
  const read = (path: string) => (path === "/sessions/named.jsonl" ? "xtrm-xt-pi-specnest-events-build" : null)
  assert.equal(pickSessionFile([newer, named], "xtrm-xt-pi-specnest-events-build", START, read), named.file)
})

test("without a start time the name rule is unchanged", () => {
  assert.equal(pickSessionFile([LIVE, OTHER, STALE], "xtrm-xt-pi-specnest-events-build", null, nameOf), STALE.file)
})

test("every file older than the process falls back to the whole set rather than to nothing", () => {
  assert.equal(pickSessionFile([LIVE, OTHER], "xtrm-xt-pi-specnest-events-build", at("2026-12-02T00:00:00Z"), nameOf), LIVE.file)
})

test("no files, no answer", () => {
  assert.equal(pickSessionFile([], "anything", START, nameOf), null)
})
