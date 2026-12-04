import { strict as assert } from "node:assert"
import { test } from "node:test"

import { collectPanes } from "../server/discover.ts"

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
  const results = [
    { panes: [pane("/tmp/a.sock")] },
    { panes: [], error: "no server running on /tmp/b.sock" },
  ]
  const collected = collectPanes(results)
  assert.equal(collected.panes.length, 1, "the reachable socket still contributes its panes")
  assert.deepEqual(collected.socketErrors, { "/tmp/b.sock": "no server running on /tmp/b.sock" })
})

test("every socket failing is still one error, not a silent empty picture", () => {
  const collected = collectPanes([{ panes: [], error: "no server running on /tmp/a.sock" }, { panes: [], error: "no server running on /tmp/b.sock" }])
  assert.equal(collected.panes.length, 0)
  assert.match(collected.error ?? "", /\/tmp\/a\.sock/)
  assert.equal(Object.keys(collected.socketErrors ?? {}).length, 2)
})
