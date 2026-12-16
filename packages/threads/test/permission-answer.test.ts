/**
 * The answer route's decision, tested without tmux (XTRM-1192).
 *
 * `answerPlan` is where the safety lives: it re-reads the captured screen, refuses when the dialog has
 * closed, and maps an action to the one key the provider's dialog understands. The route itself is
 * covered in `test/http-write.test.ts`.
 */
import assert from "node:assert/strict"
import test from "node:test"

import { answerPlan, claudeKeys } from "../server/permission-answer.ts"
import { permissionCommand } from "../src/lib/permission.ts"

const PI_SCREEN = [
  " Dangerous Command Detected",
  "",
  " This command contains recursive force delete:",
  "",
  "────────────────────────────────────────",
  "  1 rm -rf /tmp/perm-demo/victim",
  "────────────────────────────────────────",
  "",
  " Allow execution?",
  "",
  " ↑/↓ or j/k: scroll • y/enter: allow • a: session • n/esc: deny • s: decline & stop",
].join("\n")

const CLAUDE_SCREEN = [
  " Bash command",
  "",
  "   npm test",
  "",
  " Do you want to proceed?",
  " ❯ 1. Yes",
  "   2. Yes, and don't ask again for npm test commands",
  "   3. No, and tell Claude what to do differently (esc)",
].join("\n")

/** The planned argv, or the refusal code, so a test reads as the decision the route makes. */
function plan(provider: "pi" | "claude", screen: string, action: string): string {
  const agents = [{ paneId: "%12", provider }]
  const answer = answerPlan(agents, "%12", action, screen)
  return answer.ok ? answer.argv.join(" ") : `${answer.code} ${answer.reason}`
}

test("an open Pi dialog answers every action with its own key", () => {
  assert.equal(plan("pi", PI_SCREEN, "allow"), "send-keys -t %12 -l -- y")
  assert.equal(plan("pi", PI_SCREEN, "always"), "send-keys -t %12 -l -- a")
  assert.equal(plan("pi", PI_SCREEN, "deny"), "send-keys -t %12 -l -- n")
  assert.equal(plan("pi", PI_SCREEN, "stop"), "send-keys -t %12 -l -- s")
})

test("a closed dialog refuses every action, whatever the provider", () => {
  for (const screen of ["", " Running bash…\n", " dawid@fedora:~/dev/xtrm$ "]) {
    for (const provider of ["pi", "claude"] as const) {
      assert.match(plan(provider, screen, "allow"), /^409 /)
    }
  }
})

test("Claude's keys are the numbers of the options its dialog actually offers", () => {
  const keys = claudeKeys(CLAUDE_SCREEN)
  assert.equal(keys.allow, "1")
  assert.equal(keys.always, "2")
  assert.equal(keys.deny, "3")
  assert.equal(keys.stop, null, "a dialog with no stop option must not be answered with one")
})

test("a Claude dialog without the always option leaves that action unanswered", () => {
  const twoOption = [" Do you want to proceed?", " ❯ 1. Yes", "   2. No, and tell Claude what to do differently (esc)"].join("\n")
  const keys = claudeKeys(twoOption)
  assert.equal(keys.allow, "1")
  assert.equal(keys.deny, "2")
  assert.equal(keys.always, null)
})

test("an action the dialog does not offer is refused, not guessed", () => {
  const twoOption = [" Do you want to proceed?", " ❯ 1. Yes", "   2. No, and tell Claude what to do differently (esc)"].join("\n")
  assert.match(plan("claude", twoOption, "stop"), /^409 this prompt has no stop option/)
})

test("the command comes out of a Pi dialog without its scroll number or its frame", () => {
  assert.equal(permissionCommand(PI_SCREEN), "rm -rf /tmp/perm-demo/victim")
})

test("the command comes out of a Claude dialog without its options", () => {
  assert.equal(permissionCommand(CLAUDE_SCREEN), "npm test")
})

test("a dialog with nothing but chrome yields no command", () => {
  assert.equal(permissionCommand(" Dangerous Command Detected\n\n Allow execution?"), null)
  assert.equal(permissionCommand(""), null)
  assert.equal(permissionCommand(null), null)
})

test("a wrapped && chain comes back whole, not as its last line", () => {
  const wrapped = [
    " Dangerous Command Detected",
    "",
    " This command contains recursive force delete:",
    "",
    "──────────────────────────────────────────────",
    "  1 cd /srv/repo/packages/pi-viewer &&",
    "    git status --short | head -3; ls -a |",
    "    grep -c xtrm-scratch",
    "──────────────────────────────────────────────",
    "",
    " Allow execution?",
  ].join("\n")
  assert.equal(
    permissionCommand(wrapped),
    "cd /srv/repo/packages/pi-viewer && git status --short | head -3; ls -a | grep -c xtrm-scratch",
  )
})

test("a prompt stored without its rules still yields the whole command", () => {
  const stored = [
    "Dangerous Command Detected",
    "This command contains recursive force delete:",
    " 1 echo one && echo two && mkdir -p /tmp/x &&",
    " 1 rm -rf /tmp/x && echo three",
    "Allow execution?",
  ].join("\n")
  assert.equal(permissionCommand(stored), "echo one && echo two && mkdir -p /tmp/x && rm -rf /tmp/x && echo three")
})


test("Claude edit session-wide approval is never presented as a one-time approval", () => {
  const keys = claudeKeys("1. Yes\n2. Yes, allow all edits during this session (shift+tab)\n3. No")
  assert.equal(keys.allow, "1")
  assert.equal(keys.always, "2")
  assert.equal(keys.deny, "3")
  assert.equal(claudeKeys("1. Yes, grant an unfamiliar permission").allow, null)
})

test("Claude answer planning uses native options after the question, not numbered request text", () => {
  const screen = ["Bash command", "1. Yes", "npm test", "Do you want to proceed?", "2. Yes", "3. No", ""].join("\n")
  // The detector requires a native Yes at option 1, so a malformed dialog cannot authorize a key.
  assert.match(plan("claude", screen, "allow"), /^409 /)
})
