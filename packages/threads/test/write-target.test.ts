import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import type { ViewerAgent, ViewerSession } from "../src/shared/types.ts"

const scratch = mkdtempSync(join(tmpdir(), "threads-write-target-"))
process.env.PI_VIEWER_TMUX_SOCKET = join(scratch, "absent.sock")
const { handleApi, overrideWriteDiscovery } = await import("../server/api.ts")
test.after(() => rmSync(scratch, { recursive: true, force: true }))

test("qualified or stale actions cannot send keys to a matching default pane", async (t) => {
  const primary: ViewerSession = {
    name: "same", serverId: "/tmux/primary", generation: "41:/tmux/primary", defaultSocket: true, capturedAt: 0,
    agents: [{ paneId: "%1", panePid: 777, status: "working" } as ViewerAgent],
  }
  const secondary: ViewerSession = {
    ...primary, serverId: "/tmux/secondary", generation: "82:/tmux/secondary", defaultSocket: false,
    agents: [...primary.agents, { paneId: "%2", panePid: 888, status: "working" } as ViewerAgent],
  }
  let discoveries = 0
  overrideWriteDiscovery(async () => {
    discoveries += 1
    return { sessions: [secondary, primary] }
  })
  const server = createServer((req, res) => void handleApi(req, res))
  t.after(() => {
    overrideWriteDiscovery(null)
    return new Promise<void>((resolve) => server.close(() => resolve()))
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const post = (path: string, extra: Record<string, unknown> = {}) => fetch(origin + path, {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ paneId: "%1", text: "fixture", ...extra }),
  })

  assert.equal((await post("/api/send?t=%2Ftmux%2Fsecondary")).status, 403)
  assert.equal((await post("/api/stop", { host: "another-host" })).status, 403)
  assert.equal(discoveries, 0)
  // The generation is the tmux server process: after a restart a stale one is refused, even
  // though the socket (and so the identity) is unchanged.
  assert.equal((await post("/api/send", { generation: "40:/tmux/primary" })).status, 409)
  // The live generation with a pid from before the restart: the pane id was reused, the process not.
  assert.equal((await post("/api/stop", { generation: primary.generation, panePid: 666 })).status, 409)
  // A socket path is identity, not generation: it cannot stand in for one.
  assert.equal((await post("/api/stop", { generation: primary.serverId, panePid: 777 })).status, 409)
  assert.equal((await post("/api/stop", { paneId: "%2" })).status, 404)
})
