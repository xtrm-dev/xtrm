import assert from "node:assert/strict"
import test from "node:test"

import {
  argvOf, defaultPlacement, EMPTY_PREFS, launchBlocked, modelPlaceholder, modelSuggestions, newDraft, placementBlocked,
  placementLabel, promptLocked, readPrefs, rememberLaunch, requestOf, withIssue, withRepo, withRole, withRuntime,
} from "../src/lib/draft.ts"
import { CODEX_PLACEMENT_REASON } from "../src/shared/launch.ts"

const draft = newDraft({ kind: "session" }, EMPTY_PREFS, "/home/u/dev/xtrm")
const roles = [{ name: "worker", description: "", category: "build", model: "openai/gpt-5" }, { name: "advisor", description: "", category: "analysis", model: "claude-bridge/claude-opus-5-5" }]

test("a fresh draft launches a plain claude New session in the fallback repo", () => {
  assert.deepEqual(argvOf(draft), ["xt", "claude", "--no-attach", "--json", "--new-session"])
  assert.equal(requestOf(draft).cwd, "/home/u/dev/xtrm")
  assert.equal(launchBlocked(draft), null)
})

test("(d) opens on the selected window's pane placement, which claude and pi launch (CORE-2826)", () => {
  assert.deepEqual(defaultPlacement(null), { kind: "session" })
  assert.deepEqual(defaultPlacement({ kind: "session", session: "xx" }), { kind: "session" })
  const pane = defaultPlacement({ kind: "window", session: "xx", window: 2 })
  assert.deepEqual(pane, { kind: "pane", session: "xx", window: 2 })
  assert.deepEqual(defaultPlacement({ kind: "pane", session: "xx", window: 3, paneId: "%9" }), { kind: "pane", session: "xx", window: 3 })
  for (const runtime of ["claude", "pi"] as const) {
    for (const placement of [pane, { kind: "window", session: "xx" } as const]) {
      assert.equal(placementBlocked(placement, runtime), null, `${runtime} ${placement.kind}`)
      assert.equal(launchBlocked({ ...draft, runtime, placement }), null, `${runtime} ${placement.kind}`)
    }
  }
  assert.equal(placementLabel(pane, "workers"), "Add pane to xx › workers")
})

test("codex stays limited to a new session, with its reason (CORE-2829)", () => {
  assert.equal(placementBlocked({ kind: "session" }, "codex"), null)
  assert.equal(placementBlocked({ kind: "window", session: "xx" }, "codex"), CODEX_PLACEMENT_REASON)
  assert.equal(placementBlocked({ kind: "pane", session: "xx", window: 2 }, "codex"), CODEX_PLACEMENT_REASON)
  assert.equal(launchBlocked({ ...draft, runtime: "codex", placement: { kind: "pane", session: "xx", window: 2 } }), CODEX_PLACEMENT_REASON)
})

test("the window and pane argv keep --json and always name the session, as the Command disclosure shows them", () => {
  assert.deepEqual(argvOf({ ...draft, placement: { kind: "pane", session: "xx", window: 2 } }).slice(4), ["--pane", "xx:2", "--layout", "tiled"])
  assert.deepEqual(argvOf({ ...draft, placement: { kind: "window", session: "xx", windowName: "w2" } }).slice(4), ["--window", "--session", "xx", "--window-name", "w2"])
})

test("runtime and role changes reset the model to the default", () => {
  const withModel = { ...draft, model: "openai/gpt-5" }
  assert.equal(withRuntime(withModel, "pi").model, "")
  assert.equal(withRole(withModel, "worker").model, "")
})

test("an Anthropic model is never sent with pi, and never suggested for it", () => {
  assert.equal(requestOf({ ...draft, runtime: "pi", model: "anthropic/claude-opus-5-5" }).model, undefined)
  assert.deepEqual(modelSuggestions("pi", roles, ["claude-sonnet-5-5", "openai/gpt-5"]), ["openai/gpt-5"])
  assert.deepEqual(modelSuggestions("claude", roles, ["claude-sonnet-5-5"]), ["claude-sonnet-5-5", "openai/gpt-5", "claude-bridge/claude-opus-5-5"])
})

test("the model placeholder names the role's default, else the runtime's", () => {
  assert.equal(modelPlaceholder(draft, roles), "Claude default")
  assert.equal(modelPlaceholder({ ...draft, role: "worker" }, roles), "worker default (openai/gpt-5)")
})

test("with a role and an issue the issue is the prompt: the box locks and no --prompt is sent", () => {
  const typed = { ...draft, prompt: "do it" }
  const bound = withIssue(withRole(typed, "worker"), "XTRM-1078")
  assert.equal(promptLocked(bound), true)
  assert.equal(bound.prompt, "")
  assert.deepEqual(argvOf(bound).slice(-4), ["--role", "worker", "--issue", "XTRM-1078"])
  assert.equal(withIssue(typed, "XTRM-1").prompt, "do it", "an issue without a role is metadata; the prompt stays")
})

test("a repo change resets the issue", () => {
  assert.equal(withRepo({ ...draft, issue: "XTRM-1" }, "/other").issue, "")
})

test("a bad thread name blocks the launch with the rule", () => {
  assert.match(launchBlocked({ ...draft, name: "has space" }) ?? "", /letters, digits/)
})

test("prefs: tolerant read, the last five repos and models, the last choices as defaults", () => {
  assert.deepEqual(readPrefs("not json"), EMPTY_PREFS)
  assert.deepEqual(readPrefs(JSON.stringify({ runtime: "bash", repos: ["/a", 3] })).runtime, "claude")
  let prefs = EMPTY_PREFS
  for (const n of [1, 2, 3, 4, 5, 6]) prefs = rememberLaunch(prefs, { ...draft, cwd: `/r${n}`, model: `m${n}`, runtime: "pi", role: "worker" })
  assert.deepEqual(prefs.repos, ["/r6", "/r5", "/r4", "/r3", "/r2"])
  assert.deepEqual(prefs.models, ["m6", "m5", "m4", "m3", "m2"])
  const next = newDraft({ kind: "session" }, prefs, "/fallback")
  assert.equal(next.cwd, "/r6")
  assert.equal(next.runtime, "pi")
  assert.equal(next.role, "worker")
})
