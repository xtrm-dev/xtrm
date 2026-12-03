import assert from "node:assert/strict"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { after, test } from "node:test"

import { handleApi, resetDiscovery, seedDiscovery } from "../server/api.ts"
import type { ThreadMeta, ViewerAgent } from "../src/shared/types.ts"

after(() => resetDiscovery())

const SOCKET = "/tmux/host-generation/default"
const GENERATION = "4100:/tmux/host-generation/default"

function agent(): ViewerAgent {
  return {
    id: "p:root:pi:generation",
    paneId: "%0",
    session: "host-generation",
    window: "%0",
    name: "root",
    provider: "pi",
    status: "idle",
    cwd: "/tmp",
    prompt: "",
    seq: 0,
    lastActivity: 0,
  } as unknown as ViewerAgent
}

async function serve(): Promise<{ base: string; close: () => Promise<void> }> {
  seedDiscovery({
    sessions: [
      {
        name: "host-generation",
        serverId: SOCKET,
        generation: GENERATION,
        tmuxServer: SOCKET,
        defaultSocket: true,
        tmuxEpoch: "4100",
        agents: [agent()],
        capturedAt: Date.now(),
      },
    ],
  } as never)
  const server = createServer((req, res) => {
    void handleApi(req, res)
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address() as AddressInfo
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

test("thread meta carries the live generation beside the socket identity", async () => {
  const { base, close } = await serve()
  try {
    const meta = (await (await fetch(`${base}/api/thread?meta=1&session=host-generation`)).json()) as ThreadMeta
    assert.equal(meta.serverId, SOCKET, "identity is the socket, unchanged by a restart")
    assert.equal(meta.generation, GENERATION, "the live generation travels with the meta the browser caches")
  } finally {
    await close()
  }
})

test("the generation the browser holds from the meta passes the detail guards", async () => {
  const { base, close } = await serve()
  try {
    const meta = (await (await fetch(`${base}/api/thread?meta=1&session=host-generation`)).json()) as ThreadMeta
    // The browser sends what the meta gave it. When the meta omits the generation the client
    // falls back to the socket, which is not the generation and used to 409 on a fresh page.
    const sent = meta.generation ?? meta.serverId
    const reply = await fetch(
      `${base}/api/activation?session=host-generation&p=${encodeURIComponent("%0")}&id=act:none&generation=${encodeURIComponent(sent)}`,
    )
    assert.equal(reply.status, 404, "the guard passed and the missing activation answered 404, not 409")
    const stale = await fetch(
      `${base}/api/activation?session=host-generation&p=${encodeURIComponent("%0")}&id=act:none&generation=${encodeURIComponent(`4101:${SOCKET}`)}`,
    )
    assert.equal(stale.status, 409, "a restart still invalidates a held generation")
  } finally {
    await close()
  }
})
