import assert from "node:assert/strict"
import test from "node:test"

import { parseTmuxPanes } from "../server/discover.ts"
import { agentKey } from "../src/shared/agent-key.ts"

const row = (worktree: string, branch: string) =>
  ["xx", "2", "@4", "workers", "1", "%16", "4242", "claude", "/home/u/dev/xtrm", "title", "worker", "999", "/tmp/tmux-1000/default", worktree, branch].join("\t")

test("@agent_worktree and @agent_branch are read with the role", () => {
  const { panes } = parseTmuxPanes(row("/home/u/dev/xtrm/.xtrm/worktrees/x", "xt/x") + "\n")
  assert.equal(panes.length, 1)
  assert.equal(panes[0]!.role, "worker")
  assert.equal(panes[0]!.worktree, "/home/u/dev/xtrm/.xtrm/worktrees/x")
  assert.equal(panes[0]!.branch, "xt/x")
})

test("unset identity options read as null, not as empty strings", () => {
  const { panes } = parseTmuxPanes(row("", " ") + "\n")
  assert.equal(panes[0]!.worktree, null)
  assert.equal(panes[0]!.branch, null)
})

test("a row from an older format without the two fields still parses", () => {
  const old = ["xx", "1", "@1", "w", "1", "%1", "1", "pi", "/p", "t", "", "9", "/s"].join("\t")
  const { panes } = parseTmuxPanes(old)
  assert.equal(panes[0]!.worktree, null)
  assert.equal(panes[0]!.branch, null)
})

test("no tmux output: the message names the socket that was asked (XTRM-1162 item 2)", () => {
  const { panes, error } = parseTmuxPanes(null, "/tmp/pv/s.sock")
  assert.deepEqual(panes, [])
  assert.match(error ?? "", /tmux is not running on \/tmp\/pv\/s\.sock/)
})

test("a missing socket field falls back to the requested socket", () => {
  const fields = row("", "").split("\t")
  fields[12] = ""
  const { panes } = parseTmuxPanes(fields.join("\t"), "/private/threads.sock")
  assert.equal(panes[0]?.socketPath, "/private/threads.sock")
})

test("host, socket and pane each distinguish an agent", () => {
  const keys = new Set([
    agentKey("laptop", "/tmux/default", "%1"),
    agentKey("desktop", "/tmux/default", "%1"),
    agentKey("laptop", "/tmux/secondary", "%1"),
    agentKey("laptop", "/tmux/default", "%2"),
  ])
  assert.equal(keys.size, 4)
})
