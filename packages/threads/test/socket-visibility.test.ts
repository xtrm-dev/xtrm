import { strict as assert } from "node:assert"
import { test } from "node:test"

import { collectPanes, noTmuxMessage } from "../server/discover.ts"

/**
 * A configured secondary socket that stops answering used to disappear: the sidebar showed the panes of the
 * sockets that worked and said nothing about the one that did not, so a peer's agents silently vanished
 * (PR #551 review 7). A failure has to travel with the result the viewer receives.
 */
const pane = (socket: string) => ({
  session: "work", windowIndex: 0, windowId: "@1", windowName: "w0", paneIndex: 0, paneId: "%0",
  panePid: 100, command: "bash", cwd: "/tmp", title: "", role: null, serverPid: "41",
  socketPath: socket, defaultSocket: false, worktree: null, branch: null, parentPane: null,
  dispatcher: null, holder: null, issue: null,
})

test("a socket that fails is reported beside the panes that worked", () => {
  // The message is the one production sends for a dead socket, and the key is the configured socket —
  // deriving either from the other's text is how the first attempt passed while doing nothing (review 8).
  const reads = [
    { socket: "/tmp/a.sock", result: { panes: [pane("/tmp/a.sock")] } },
    { socket: "/tmp/b.sock", result: { panes: [], error: noTmuxMessage("/tmp/b.sock") } },
  ]
  const collected = collectPanes(reads)
  assert.equal(collected.panes.length, 1, "the reachable socket still contributes its panes")
  assert.deepEqual(collected.socketErrors, { "/tmp/b.sock": noTmuxMessage("/tmp/b.sock") })
  assert.doesNotMatch(Object.keys(collected.socketErrors ?? {}).join(), /^\(set |tmux is not running/, "the key is a socket, not the message")
})

test("every socket failing is still one error, not a silent empty picture", () => {
  const collected = collectPanes([
    { socket: "/tmp/a.sock", result: { panes: [], error: noTmuxMessage("/tmp/a.sock") } },
    { socket: "/tmp/b.sock", result: { panes: [], error: noTmuxMessage("/tmp/b.sock") } },
  ])
  assert.equal(collected.panes.length, 0)
  assert.match(collected.error ?? "", /\/tmp\/a\.sock/)
  assert.deepEqual(Object.keys(collected.socketErrors ?? {}), ["/tmp/a.sock", "/tmp/b.sock"])
})
