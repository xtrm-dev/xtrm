/**
 * Discovery probe for the two-socket identity test: the socket list is read when the server
 * modules load, so one process can only answer for one configuration (XTRM-1140).
 */
import { discoverAsync } from "../../server/discover.ts"
import { threadCacheKey } from "../../server/thread-cache.ts"
import { threadReadKey } from "../../src/lib/readstate.ts"

const discovery = await discoverAsync()
const sessions = discovery.sessions.map((session) => ({
  name: session.name,
  host: session.host ?? null,
  serverId: session.serverId,
  generation: session.generation ?? null,
  threadKey: threadCacheKey(session),
  readKey: threadReadKey(session.serverId, session.name, session.host, session.generation),
  agents: session.agents.map((agent) => ({
    id: agent.id,
    paneId: agent.paneId,
    key: agent.key ?? null,
    epoch: agent.tmuxEpoch ?? null,
  })),
}))
process.stdout.write(JSON.stringify({ error: discovery.error ?? null, sessions }))
