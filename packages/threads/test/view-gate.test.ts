import assert from "node:assert/strict"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { after, test } from "node:test"

import { handleApi, resetDiscovery, seedDiscovery } from "../server/api.ts"
import { overridePickerRun } from "../server/pickers.ts"
import { attachSystemActivity, resetSystemActivity } from "../server/system-activity.ts"
import type { ViewerAgent, ViewerSession } from "../src/shared/types.ts"

// XTRM-1365: the visibility gate is wired through the routes a viewer actually reads. A pane is
// "on screen" only because /api/thread (or the stream projection, which shares threadOf) served it.

after(() => {
  resetDiscovery()
  resetSystemActivity()
  overridePickerRun(null)
})

function agent(pane: string, window: string, repository: string): ViewerAgent {
  return {
    id: pane, paneId: pane, panePid: 1, provider: "pi", tmuxSession: "vg", windowIndex: Number(window.slice(1)), windowId: window,
    windowName: "vg", paneIndex: 0, name: pane, role: null, title: pane, cwd: "/tmp", sessionFile: null, sessionId: pane,
    sessionName: "vg", model: null, thinkingLevel: null, modifiedAt: Date.now(), lastWriteAt: 0, eventCount: 0,
    githubRepo: repository, worktree: `/w/${pane}`, branch: `xt/${pane.slice(1)}`, specialists: [],
  } as unknown as ViewerAgent
}

test("only panes served by /api/thread start GitHub reads: pane, window and whole-session scopes", async () => {
  resetSystemActivity()
  const lists: string[] = []
  overridePickerRun(async (file, args) => {
    assert.equal(file, "gh")
    const path = args.find((arg) => arg.startsWith("repos/"))!
    lists.push(path)
    return "[]"
  })
  const session = {
    name: "vg", tmuxServer: "/fixture/default.sock", defaultSocket: true, serverId: "s", capturedAt: Date.now(),
    agents: [agent("%1", "@1", "one/a"), agent("%2", "@2", "two/b"), agent("%3", "@3", "three/c")],
  } as unknown as ViewerSession
  seedDiscovery({ sessions: [session] })
  const server = createServer((req, res) => {
    void handleApi(req, res).then((handled) => {
      if (!handled) res.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const flush = () => new Promise((resolve) => setImmediate(resolve))
  const pass = async () => { attachSystemActivity([session], []); await flush() }
  try {
    await pass()
    assert.deepEqual(lists, [], "nothing read yet: no GitHub call")

    assert.equal((await fetch(`${base}/api/thread?session=vg&scope=all&p=%251`)).status, 200)
    await pass()
    assert.deepEqual(lists, ["repos/one/a/pulls"], "pane scope: only that pane's repository")

    assert.equal((await fetch(`${base}/api/thread?session=vg&scope=all&w=%402`)).status, 200)
    await pass()
    assert.deepEqual(lists, ["repos/one/a/pulls", "repos/two/b/pulls"], "window scope adds that window's pane")

    assert.equal((await fetch(`${base}/api/thread?session=vg&scope=all`)).status, 200)
    await pass()
    assert.deepEqual(lists.sort(), ["repos/one/a/pulls", "repos/three/c/pulls", "repos/two/b/pulls"], "whole-session view covers every pane")
  } finally {
    server.close()
  }
})
